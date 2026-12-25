package sync

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	gosync "sync"
	"time"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	"github.com/ziyixi/todofy/packages/go-jobkit/durable"
)

type takenSnapshot struct {
	Seq       int64   `json:"seq"`
	Bytes     int64   `json:"bytes"`
	Chunks    int     `json:"chunks"`
	CreatedAt float64 `json:"created_at"`
}

type writtenManifest struct {
	Key   string `json:"key"`
	Blobs int    `json:"blobs"`
}

// JobsDir is where the store's jobs keep their log and their unfinished runs.
func JobsDir(dataDir string) string { return filepath.Join(dataDir, "jobs") }

// BackupJob copies the whole store, for the job kv-store-backup of app.toml: a consistent snapshot in chunks named by
// their hash, then the large values Storage does not have, and the manifest last. The next deltas build on it.
func BackupJob(eng *engine.Engine, storage *gojobkit.StorageObjects, chunkBytes int) durable.Handler {
	return func(run *durable.Run) (map[string]any, error) { return backupSteps(run, eng, storage, chunkBytes) }
}

func backupSteps(run *durable.Run, eng *engine.Engine, storage *gojobkit.StorageObjects, chunkBytes int) (map[string]any, error) {
	file := filepath.Join(run.Dir(), "snapshot.db")
	snapshot, err := durable.Step(run, "snapshot", func(context.Context) (takenSnapshot, error) {
		return takeSnapshot(eng, file, chunkBytes, run.Now())
	})
	if err != nil {
		return nil, err
	}
	if err := checkSnapshot(eng, file, snapshot); err != nil {
		return nil, err
	}
	// Asked once, by the first step that sends something, and no step itself: a later look must not trust an older list.
	remote := gosync.OnceValues(func() (map[string]bool, error) { return existingRemoteObjects(storage) })
	parts := make([]snapshotPart, snapshot.Chunks)
	for i := range parts {
		parts[i], err = durable.Step(run, fmt.Sprintf("chunk/%d", i), func(context.Context) (snapshotPart, error) {
			return uploadChunk(storage, remote, file, int64(i), chunkBytes)
		})
		if err != nil {
			return nil, err
		}
	}
	blobs, err := engine.SnapshotBlobs(file)
	if err != nil {
		return nil, err
	}
	manifest, err := durable.Step(run, "manifest", func(context.Context) (writtenManifest, error) {
		keys, err := remote()
		if err != nil {
			return writtenManifest{}, err
		}
		blobObjects, _, err := uploadMissingBlobs(eng, storage, blobs, keys)
		if err != nil {
			return writtenManifest{}, err
		}
		return writeBaseManifest(storage, snapshot, parts, blobObjects)
	})
	if err != nil {
		return nil, err
	}
	if _, err := durable.Step(run, "commit", func(context.Context) (bool, error) {
		return true, eng.CommitBaseMeta(manifest.Key, snapshot.Seq, blobs)
	}); err != nil {
		return nil, err
	}
	cleaned, err := durable.Step(run, "cleanup", func(context.Context) (cleanupResult, error) {
		result, err := emitDropboxCleanupLocked(storage, snapshot.CreatedAt, eng.DataDir)
		var refused *gojobkit.JobError
		if errors.As(err, &refused) {
			return cleanupResult{Skipped: refused.Code}, nil // the backup is whole, and the next one plans a cleanup again
		}
		return result, err
	})
	counts := map[string]any{
		"snapshot_chunks": snapshot.Chunks, "referenced_blobs": manifest.Blobs, "cleanup_entries": cleaned.Entries,
	}
	if cleaned.Skipped != "" {
		counts["cleanup_skipped"] = cleaned.Skipped
	}
	return counts, err
}

func takeSnapshot(eng *engine.Engine, file string, chunkBytes int, now time.Time) (takenSnapshot, error) {
	eng.CleanupTempFiles()
	if _, err := eng.PruneOrphanBlobs(engine.OrphanBlobTTLMs); err != nil {
		return takenSnapshot{}, err
	}
	seq, err := eng.SnapshotTo(file)
	if err != nil {
		return takenSnapshot{}, err
	}
	info, err := os.Stat(file)
	if err != nil {
		return takenSnapshot{}, err
	}
	chunks := (info.Size() + int64(chunkBytes) - 1) / int64(chunkBytes)
	return takenSnapshot{Seq: seq, Bytes: info.Size(), Chunks: int(chunks), CreatedAt: float64(now.Unix())}, nil
}

// checkSnapshot starts over when an earlier look's snapshot is gone, or when the hourly job copied more since it was
// taken. A restore takes the newest base and only the deltas made on it: this base would hide the writes copied in
// between. No other copy runs beside this one (both jobs name the same `exclusive`), so one check a look is enough.
func checkSnapshot(eng *engine.Engine, file string, snapshot takenSnapshot) error {
	if info, err := os.Stat(file); err != nil || info.Size() != snapshot.Bytes {
		return durable.StartOver()
	}
	_, flushed, err := eng.SeqPair()
	if err != nil {
		return err
	}
	last, err := eng.GetMeta("last_base_manifest", "")
	if err != nil {
		return err
	}
	key := baseManifestKey(snapshot)
	if last != key && (flushed > snapshot.Seq || last > key) {
		return durable.StartOver()
	}
	return nil
}

func baseManifestKey(snapshot takenSnapshot) string {
	return "manifests/" + stampKey(snapshot.CreatedAt) + "-base.json"
}

// uploadChunk stores one chunk under its hash, unless Storage has it from an earlier day. Sent again, it is the same
// object, and Storage keeps the first.
func uploadChunk(storage *gojobkit.StorageObjects, remote func() (map[string]bool, error), file string, index int64,
	chunkBytes int,
) (snapshotPart, error) {
	keys, err := remote()
	if err != nil {
		return snapshotPart{}, err
	}
	source, err := os.Open(file)
	if err != nil {
		return snapshotPart{}, err
	}
	defer func() { _ = source.Close() }()
	raw, err := io.ReadAll(io.NewSectionReader(source, index*int64(chunkBytes), int64(chunkBytes)))
	if err != nil {
		return snapshotPart{}, err
	}
	gz, err := gzipDeterministic(raw)
	if err != nil {
		return snapshotPart{}, err
	}
	part := snapshotPart{SHA256: sha256Hex(gz), Bytes: len(gz), RawBytes: len(raw)}
	key := "objects/" + part.SHA256
	if keys[key] {
		return part, nil
	}
	return part, storage.PutAlone(key, gz)
}

func writeBaseManifest(storage *gojobkit.StorageObjects, snapshot takenSnapshot, parts []snapshotPart,
	blobObjects []manifestObject,
) (writtenManifest, error) {
	chunkObjects := make([]manifestObject, len(parts))
	for i, part := range parts {
		chunkObjects[i] = manifestObject{Key: "objects/" + part.SHA256, Bytes: part.Bytes, SHA256: part.SHA256}
	}
	written := writtenManifest{Key: baseManifestKey(snapshot), Blobs: len(blobObjects)}
	return written, storage.PutAlone(written.Key, marshalCompact(map[string]any{
		"base_manifest":   nil,
		"created_at":      stampISO(snapshot.CreatedAt),
		"dirty_seq":       snapshot.Seq,
		"format":          KvManifestFormat,
		"kind":            "base",
		"objects":         mergeManifestObjects(chunkObjects, blobObjects),
		"snapshot_parts":  parts,
		"snapshot_sha256": parts[0].SHA256,
	}))
}
