package sync

import (
	"context"
	"fmt"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
)

// deltaPlan is what one slot copies: the writes after Flushed, on top of the base Storage has.
type deltaPlan struct {
	Base      string  `json:"base"`
	Flushed   int64   `json:"flushed"`
	Dirty     int64   `json:"dirty"`
	CreatedAt float64 `json:"created_at"`
}

type uploadedPage struct {
	Part  deltaPart `json:"part"`
	Blobs []string  `json:"blobs"`
	Ops   int       `json:"ops"`
	Seq   int64     `json:"seq"`
}

// DeltaJob copies what was written since the last copy, for the job kv-store-flush of app.toml. With nothing written it
// asks Storage nothing, and a store that has no base yet gets one.
func DeltaJob(eng *engine.Engine, storage *gojobkit.StorageObjects, pageRows, chunkBytes int) durable.Handler {
	return func(run *durable.Run) (map[string]any, error) {
		dirty, flushed, err := eng.SeqPair()
		if err != nil {
			return nil, err
		}
		if dirty <= flushed {
			return map[string]any{"ops": 0}, nil
		}
		base, err := eng.GetMeta("last_base_manifest", "")
		if err != nil {
			return nil, err
		}
		plan, err := durable.Step(run, "plan", func(context.Context) (deltaPlan, error) {
			return deltaPlan{Base: base, Flushed: flushed, Dirty: dirty, CreatedAt: float64(run.Now().Unix())}, nil
		})
		if err != nil {
			return nil, err
		}
		if plan.Base != base { // a whole copy took place since, with all that this one had planned
			return nil, durable.StartOver()
		}
		if !baseManifestPattern.MatchString(base) {
			return backupSteps(run, eng, storage, chunkBytes)
		}
		return deltaSteps(run, eng, storage, plan, pageRows)
	}
}

func deltaSteps(run *durable.Run, eng *engine.Engine, storage *gojobkit.StorageObjects, plan deltaPlan,
	pageRows int,
) (map[string]any, error) {
	var pages []uploadedPage
	ops, last := 0, plan.Flushed
	for {
		page, err := durable.Step(run, fmt.Sprintf("page/%d", len(pages)), func(context.Context) (uploadedPage, error) {
			return uploadPage(eng, storage, last, pageRows)
		})
		if err != nil {
			return nil, err
		}
		if page.Ops == 0 {
			break
		}
		pages, ops, last = append(pages, page), ops+page.Ops, page.Seq
	}
	var blobs []string
	for _, page := range pages {
		blobs = append(blobs, page.Blobs...)
	}
	if len(pages) == 0 {
		last = plan.Dirty // counted writes that left nothing to copy
	} else if _, err := durable.Step(run, "manifest", func(context.Context) (string, error) {
		return writeDeltaManifest(eng, storage, plan, pages, blobs)
	}); err != nil {
		return nil, err
	}
	_, err := durable.Step(run, "commit", func(context.Context) (bool, error) {
		if err := eng.MarkBlobsUploaded(blobs); err != nil {
			return false, err
		}
		advanced, err := eng.AdvanceFlushedSeq(plan.Base, last)
		if err == nil && !advanced {
			err = durable.StartOver()
		}
		return advanced, err
	})
	return map[string]any{"ops": ops, "delta_chunks": len(pages), "referenced_blobs": len(blobs)}, err
}

// uploadPage stores the next page of writes after a sequence number; a page without any ends the copy.
func uploadPage(eng *engine.Engine, storage *gojobkit.StorageObjects, after int64, pageRows int) (uploadedPage, error) {
	rows, err := eng.ChangelogPage(after, pageRows, DeltaPageBytes)
	if err != nil || len(rows) == 0 {
		return uploadedPage{}, err
	}
	gz, blobs, err := encodeDeltaPage(rows)
	if err != nil {
		return uploadedPage{}, err
	}
	part := deltaPart{SHA256: sha256Hex(gz), Bytes: len(gz)}
	page := uploadedPage{Part: part, Blobs: blobs, Ops: len(rows), Seq: rows[len(rows)-1].Seq}
	return page, storage.PutAlone("objects/"+part.SHA256, gz)
}

func writeDeltaManifest(eng *engine.Engine, storage *gojobkit.StorageObjects, plan deltaPlan, pages []uploadedPage,
	blobs []string,
) (string, error) {
	var blobObjects []manifestObject
	if len(blobs) > 0 {
		remote, err := existingRemoteObjects(storage)
		if err != nil {
			return "", err
		}
		if blobObjects, _, err = uploadMissingBlobs(eng, storage, blobs, remote); err != nil {
			return "", err
		}
	}
	parts, objects := make([]deltaPart, len(pages)), make([]manifestObject, len(pages))
	for i, page := range pages {
		parts[i] = page.Part
		objects[i] = manifestObject{Key: "objects/" + page.Part.SHA256, Bytes: page.Part.Bytes, SHA256: page.Part.SHA256}
	}
	key := "manifests/" + stampKey(plan.CreatedAt) + "-delta.json"
	return key, storage.PutAlone(key, marshalCompact(map[string]any{
		"base_manifest": plan.Base,
		"created_at":    stampISO(plan.CreatedAt),
		"delta_parts":   parts,
		"delta_sha256":  parts[0].SHA256,
		"dirty_seq":     pages[len(pages)-1].Seq,
		"format":        KvManifestFormat,
		"kind":          "delta",
		"objects":       mergeManifestObjects(objects, blobObjects),
	}))
}
