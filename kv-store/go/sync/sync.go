package sync

import (
	"bytes"
	"compress/gzip"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"syscall"
	"time"

	"github.com/ziyixi/todofy/kv-store/go/engine"
	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

const (
	kvBackupInfo       = "todofy storage kv-backup v1"
	KvManifestFormat   = "kv-backup-v1"
	SnapshotChunkBytes = 16 * 1024 * 1024
	DeltaPageRows      = 5000
	DeltaPageBytes     = 16 * 1024 * 1024
	MaxRestoreDBBytes  = 8 * 1024 * 1024 * 1024
)

var reportKeyPattern = regexp.MustCompile(`\A[0-9a-fA-F]{64}\z`)

func init() {
	if err := gojobkit.DeclareCodes(map[string]string{
		"manifest_invalid":         "a kv-backup-v1 manifest is malformed",
		"snapshot_sha256_mismatch": "a restored snapshot chunk did not match its SHA-256",
		"snapshot_size_mismatch":   "a restored snapshot chunk did not match its expected raw length",
		"snapshot_too_large":       "a restored database exceeded the safety size ceiling",
		"delta_sha256_mismatch":    "a restored delta chunk did not match its SHA-256",
	}); err != nil {
		panic(err)
	}
}

// KvStorageKey computes RFC 5869 HKDF-SHA256 matching `storage/deploy/deploy-vars.mjs:kvBackupKey`.
func KvStorageKey(reportKey string) (string, error) {
	if !reportKeyPattern.MatchString(reportKey) {
		return "", errors.New("report_key_invalid")
	}
	keyBytes, err := hex.DecodeString(reportKey)
	if err != nil {
		return "", errors.New("report_key_invalid")
	}
	extract := hmac.New(sha256.New, make([]byte, 32))
	extract.Write(keyBytes)
	prk := extract.Sum(nil)

	expand := hmac.New(sha256.New, prk)
	expand.Write([]byte(kvBackupInfo))
	expand.Write([]byte{0x01})
	okm := expand.Sum(nil)
	return "sto_" + base64.RawURLEncoding.EncodeToString(okm), nil
}

func stampKey(nowSec float64) string {
	return time.Unix(int64(math.Floor(nowSec)), 0).UTC().Format("2006-01-02T150405Z")
}

func stampISO(nowSec float64) string {
	return time.Unix(int64(math.Floor(nowSec)), 0).UTC().Format("2006-01-02T15:04:05Z")
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func gzipDeterministic(raw []byte) ([]byte, error) {
	var buf bytes.Buffer
	gw, err := gzip.NewWriterLevel(&buf, 6)
	if err != nil {
		return nil, err
	}
	gw.ModTime = time.Unix(0, 0)
	if _, err := gw.Write(raw); err != nil {
		_ = gw.Close()
		return nil, err
	}
	if err := gw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func gunzipBytes(compressed []byte) ([]byte, error) {
	gr, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		return nil, err
	}
	defer func() { _ = gr.Close() }()
	return io.ReadAll(gr)
}

func withSyncLock(dataDir string, fn func() (map[string]any, error)) (map[string]any, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	lockPath := filepath.Join(dataDir, ".sync.lock")
	f, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		return nil, err
	}
	defer func() { _ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN) }()
	return fn()
}

func existingRemoteObjects(storage *gojobkit.StorageObjects) (map[string]bool, error) {
	keys, err := storage.Keys("objects/")
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(keys))
	for _, k := range keys {
		out[k] = true
	}
	return out, nil
}

type manifestObject struct {
	Bytes  int    `json:"bytes"`
	Key    string `json:"key"`
	SHA256 string `json:"sha256"`
}

type snapshotPart struct {
	Bytes    int    `json:"bytes"`
	RawBytes int    `json:"raw_bytes"`
	SHA256   string `json:"sha256"`
}

type deltaPart struct {
	Bytes  int    `json:"bytes"`
	SHA256 string `json:"sha256"`
}

func uploadMissingBlobs(
	eng *engine.Engine,
	storage *gojobkit.StorageObjects,
	shas []string,
	remoteKeys map[string]bool,
) ([]manifestObject, []string, error) {
	unique := make(map[string]bool, len(shas))
	for _, s := range shas {
		unique[s] = true
	}
	sortedSHAs := sortedKeys(unique)
	entries := make([]manifestObject, 0, len(sortedSHAs))
	uploadedNow := make([]string, 0, len(sortedSHAs))
	for _, sha := range sortedSHAs {
		objKey := "objects/" + sha
		stats, err := eng.StatBlobs([]string{sha}, "")
		if err != nil {
			return nil, nil, err
		}
		if len(stats) == 0 || !stats[0].Known {
			return nil, nil, engine.NewKvError("INTERNAL", "KV_BACKUP_MISSING_BLOB", "Missing metadata for blob "+sha)
		}
		entries = append(entries, manifestObject{Key: objKey, Bytes: stats[0].SizeBytes, SHA256: sha})
		if remoteKeys[objKey] {
			uploadedNow = append(uploadedNow, sha)
			continue
		}
		data, err := eng.GetBlob(sha, "", nil)
		if err != nil {
			return nil, nil, err
		}
		if data == nil {
			return nil, nil, engine.NewKvError("INTERNAL", "KV_BACKUP_BLOB_UNAVAILABLE", "Local blob "+sha+" missing before upload")
		}
		if err := storage.Put(objKey, data); err != nil {
			return nil, nil, err
		}
		remoteKeys[objKey] = true
		uploadedNow = append(uploadedNow, sha)
	}
	return entries, uploadedNow, nil
}

func uploadSnapshotChunks(
	snapDB string,
	storage *gojobkit.StorageObjects,
	remoteKeys map[string]bool,
	chunkBytes int,
) ([]snapshotPart, []manifestObject, int, error) {
	if chunkBytes <= 0 {
		chunkBytes = SnapshotChunkBytes
	}
	f, err := os.Open(snapDB)
	if err != nil {
		return nil, nil, 0, err
	}
	defer func() { _ = f.Close() }()

	var parts []snapshotPart
	seen := make(map[string]bool)
	var entries []manifestObject
	totalGZ := 0
	buf := make([]byte, chunkBytes)
	for {
		n, readErr := io.ReadFull(f, buf)
		if readErr == io.EOF && len(parts) > 0 {
			break
		}
		if readErr != nil && readErr != io.EOF && readErr != io.ErrUnexpectedEOF {
			return nil, nil, 0, readErr
		}
		rawChunk := buf[:n]
		gz, gzErr := gzipDeterministic(rawChunk)
		if gzErr != nil {
			return nil, nil, 0, gzErr
		}
		sha := sha256Hex(gz)
		objKey := "objects/" + sha
		if !remoteKeys[objKey] {
			if err := storage.Put(objKey, gz); err != nil {
				return nil, nil, 0, err
			}
			remoteKeys[objKey] = true
		}
		parts = append(parts, snapshotPart{SHA256: sha, Bytes: len(gz), RawBytes: len(rawChunk)})
		if !seen[sha] {
			seen[sha] = true
			entries = append(entries, manifestObject{Key: objKey, Bytes: len(gz), SHA256: sha})
		}
		totalGZ += len(gz)
		if n == 0 || readErr == io.EOF || readErr == io.ErrUnexpectedEOF {
			break
		}
	}
	return parts, entries, totalGZ, nil
}

// SnapshotOptions overrides clock or chunk size for SnapshotBase (zero values use defaults).
type SnapshotOptions struct {
	NowSec     float64
	ChunkBytes int
}

// SnapshotBase writes a WAL-consistent daily base snapshot and emits rolling Dropbox cleanup manifests.
func SnapshotBase(eng *engine.Engine, storage *gojobkit.StorageObjects, opts SnapshotOptions) (map[string]any, error) {
	ts := opts.NowSec
	if ts <= 0 {
		ts = float64(time.Now().UnixNano()) / 1e9
	}
	return withSyncLock(eng.DataDir, func() (map[string]any, error) {
		return snapshotBaseLocked(eng, storage, ts, opts.ChunkBytes)
	})
}

func snapshotBaseLocked(eng *engine.Engine, storage *gojobkit.StorageObjects, ts float64, chunkBytes int) (map[string]any, error) {
	eng.CleanupTempFiles()
	if _, err := eng.PruneOrphanBlobs(engine.OrphanBlobTTLMs); err != nil {
		return nil, err
	}
	remoteKeys, err := existingRemoteObjects(storage)
	if err != nil {
		return nil, err
	}
	tmpDir, err := os.MkdirTemp(eng.DataDir, ".tmp-base-*")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(tmpDir) }()
	snapDB := filepath.Join(tmpDir, "snapshot.db")
	snapSeq, err := eng.SnapshotTo(snapDB)
	if err != nil {
		return nil, err
	}
	snapParts, snapEntries, totalGZ, err := uploadSnapshotChunks(snapDB, storage, remoteKeys, chunkBytes)
	if err != nil {
		return nil, err
	}
	live, err := eng.LiveBlobs()
	if err != nil {
		return nil, err
	}
	liveSHAs := make([]string, len(live))
	for i, b := range live {
		liveSHAs[i] = b.SHA256
	}
	blobEntries, uploadedSHAs, err := uploadMissingBlobs(eng, storage, liveSHAs, remoteKeys)
	if err != nil {
		return nil, err
	}
	mergedObjects := mergeManifestObjects(snapEntries, blobEntries)
	manifestKey := "manifests/" + stampKey(ts) + "-base.json"
	manifestDoc := map[string]any{
		"base_manifest":   nil,
		"created_at":      stampISO(ts),
		"dirty_seq":       snapSeq,
		"format":          KvManifestFormat,
		"kind":            "base",
		"objects":         mergedObjects,
		"snapshot_parts":  snapParts,
		"snapshot_sha256": snapParts[0].SHA256,
	}
	if err := storage.PutAlone(manifestKey, marshalCompact(manifestDoc)); err != nil {
		return nil, err
	}
	if err := eng.CommitBaseMeta(manifestKey, snapSeq, uploadedSHAs); err != nil {
		return nil, err
	}
	cRes, cErr := emitDropboxCleanupLocked(storage, ts, eng.DataDir)
	out := map[string]any{
		"status":           "base_uploaded",
		"manifest":         manifestKey,
		"dirty_seq":        snapSeq,
		"snapshot_bytes":   totalGZ,
		"snapshot_chunks":  len(snapParts),
		"referenced_blobs": len(blobEntries),
		"uploaded_batches": storage.Batches,
	}
	if cErr != nil {
		var je *gojobkit.JobError
		if errors.As(cErr, &je) {
			out["cleanup_manifest"] = nil
			out["cleanup_entries"] = 0
			out["cleanup_skipped"] = je.Code
		} else {
			return nil, cErr
		}
	} else {
		out["cleanup_manifest"] = cRes.Manifest
		out["cleanup_entries"] = cRes.Entries
	}
	return out, nil
}

func mergeManifestObjects(primary, extra []manifestObject) []manifestObject {
	seen := make(map[string]bool, len(primary)+len(extra))
	out := make([]manifestObject, 0, len(primary)+len(extra))
	for _, entry := range primary {
		if !seen[entry.Key] {
			seen[entry.Key] = true
			out = append(out, entry)
		}
	}
	for _, entry := range extra {
		if !seen[entry.Key] {
			seen[entry.Key] = true
			out = append(out, entry)
		}
	}
	return out
}

func encodeDeltaPage(rows []engine.ChangelogRow) ([]byte, []string, error) {
	ops := make([]engine.DeltaOp, 0, len(rows))
	var shas []string
	for _, r := range rows {
		var valB64 *string
		if r.HasValue {
			encoded := base64.StdEncoding.EncodeToString(r.Value)
			valB64 = &encoded
		}
		var blobPtr *string
		if r.BlobSHA256 != "" {
			s := r.BlobSHA256
			blobPtr = &s
			shas = append(shas, s)
		}
		var valSHAPtr *string
		if r.ValueSHA256 != "" {
			s := r.ValueSHA256
			valSHAPtr = &s
		}
		ops = append(ops, engine.DeltaOp{
			Seq:         r.Seq,
			Namespace:   r.Namespace,
			Key:         r.Key,
			Op:          r.Op,
			ValueBase64: valB64,
			BlobSHA256:  blobPtr,
			ValueSHA256: valSHAPtr,
			SizeBytes:   r.SizeBytes,
			UpdatedMs:   r.UpdatedMs,
			FTSText:     r.FTSText,
		})
	}
	payload := struct {
		Format string           `json:"format"`
		Ops    []engine.DeltaOp `json:"ops"`
	}{
		Format: "kv-delta-v1",
		Ops:    ops,
	}
	gz, err := gzipDeterministic(marshalCompact(payload))
	if err != nil {
		return nil, nil, err
	}
	return gz, shas, nil
}

// FlushOptions overrides clock or page sizes for FlushDelta (zero values use defaults).
type FlushOptions struct {
	NowSec    float64
	PageRows  int
	PageBytes int
}

// FlushDelta uploads incremental changelog chunks + referenced blobs (making 0 HTTP calls when clean).
func FlushDelta(eng *engine.Engine, storage *gojobkit.StorageObjects, opts FlushOptions) (map[string]any, error) {
	ts := opts.NowSec
	if ts <= 0 {
		ts = float64(time.Now().UnixNano()) / 1e9
	}
	dirty, flushed, err := eng.SeqPair()
	if err != nil {
		return nil, err
	}
	if dirty <= flushed {
		return map[string]any{
			"status":           "clean",
			"dirty_seq":        flushed,
			"flushed_seq":      flushed,
			"uploaded_batches": 0,
		}, nil
	}
	return withSyncLock(eng.DataDir, func() (map[string]any, error) {
		return flushDeltaLocked(eng, storage, ts, opts)
	})
}

type collectedDeltas struct {
	parts          []deltaPart
	objects        []manifestObject
	referencedSHAs []string
	remoteKeys     map[string]bool
	totalOps       int
	maxSeq         int64
}

func uploadDeltaPages(
	eng *engine.Engine,
	storage *gojobkit.StorageObjects,
	flushed int64,
	opts FlushOptions,
) (collectedDeltas, error) {
	pageRows := opts.PageRows
	if pageRows <= 0 {
		pageRows = DeltaPageRows
	}
	pageBytes := opts.PageBytes
	if pageBytes <= 0 {
		pageBytes = DeltaPageBytes
	}
	out := collectedDeltas{maxSeq: flushed}
	cursor := flushed
	for {
		page, err := eng.ChangelogPage(cursor, pageRows, pageBytes)
		if err != nil {
			return out, err
		}
		if len(page) == 0 {
			return out, nil
		}
		if out.remoteKeys == nil {
			out.remoteKeys, err = existingRemoteObjects(storage)
			if err != nil {
				return out, err
			}
		}
		partGZ, pageSHAs, err := encodeDeltaPage(page)
		if err != nil {
			return out, err
		}
		partSHA := sha256Hex(partGZ)
		partKey := "objects/" + partSHA
		if !out.remoteKeys[partKey] {
			if err := storage.Put(partKey, partGZ); err != nil {
				return out, err
			}
			out.remoteKeys[partKey] = true
		}
		out.parts = append(out.parts, deltaPart{SHA256: partSHA, Bytes: len(partGZ)})
		out.objects = append(out.objects, manifestObject{Key: partKey, Bytes: len(partGZ), SHA256: partSHA})
		out.referencedSHAs = append(out.referencedSHAs, pageSHAs...)
		out.totalOps += len(page)
		cursor = page[len(page)-1].Seq
		out.maxSeq = cursor
	}
}

func flushDeltaLocked(eng *engine.Engine, storage *gojobkit.StorageObjects, ts float64, opts FlushOptions) (map[string]any, error) {
	dirty, flushed, err := eng.SeqPair()
	if err != nil {
		return nil, err
	}
	if dirty <= flushed {
		return map[string]any{
			"status":           "clean",
			"dirty_seq":        dirty,
			"flushed_seq":      flushed,
			"uploaded_batches": 0,
		}, nil
	}
	lastBase, err := eng.GetMeta("last_base_manifest", "")
	if err != nil {
		return nil, err
	}
	if lastBase == "" || !baseManifestPattern.MatchString(lastBase) {
		return snapshotBaseLocked(eng, storage, ts, SnapshotChunkBytes)
	}
	col, err := uploadDeltaPages(eng, storage, flushed, opts)
	if err != nil {
		return nil, err
	}
	if len(col.parts) == 0 {
		if _, err := eng.AdvanceFlushedSeq(lastBase, dirty); err != nil {
			return nil, err
		}
		return map[string]any{
			"status":           "clean",
			"dirty_seq":        dirty,
			"flushed_seq":      dirty,
			"uploaded_batches": 0,
		}, nil
	}
	blobEntries, uploadedSHAs, err := uploadMissingBlobs(eng, storage, col.referencedSHAs, col.remoteKeys)
	if err != nil {
		return nil, err
	}
	mergedObjects := mergeManifestObjects(col.objects, blobEntries)
	manifestKey := "manifests/" + stampKey(ts) + "-delta.json"
	manifestDoc := map[string]any{
		"base_manifest": lastBase,
		"created_at":    stampISO(ts),
		"delta_parts":   col.parts,
		"delta_sha256":  col.parts[0].SHA256,
		"dirty_seq":     col.maxSeq,
		"format":        KvManifestFormat,
		"kind":          "delta",
		"objects":       mergedObjects,
	}
	if err := storage.PutAlone(manifestKey, marshalCompact(manifestDoc)); err != nil {
		return nil, err
	}
	if err := eng.MarkBlobsUploaded(uploadedSHAs); err != nil {
		return nil, err
	}
	if _, err := eng.AdvanceFlushedSeq(lastBase, col.maxSeq); err != nil {
		return nil, err
	}
	return map[string]any{
		"status":           "delta_uploaded",
		"manifest":         manifestKey,
		"base_manifest":    lastBase,
		"dirty_seq":        col.maxSeq,
		"ops":              col.totalOps,
		"delta_chunks":     len(col.parts),
		"referenced_blobs": len(blobEntries),
		"uploaded_batches": storage.Batches,
	}, nil
}

// MakeRemoteBlobFetcher returns a lazy blob fetcher reading `objects/<sha256>` from Storage.
func MakeRemoteBlobFetcher(storage *gojobkit.StorageObjects) engine.BlobFetcher {
	return func(digest string) ([]byte, error) {
		return storage.Read("objects/"+digest, engine.MaxBlobBytes)
	}
}

type restoreBaseDoc struct {
	Format         string             `json:"format"`
	Kind           string             `json:"kind"`
	SnapshotSHA256 string             `json:"snapshot_sha256"`
	SnapshotParts  []restoreSnapParts `json:"snapshot_parts"`
}

type restoreSnapParts struct {
	SHA256   string `json:"sha256"`
	RawBytes *int   `json:"raw_bytes"`
}

func restoreBaseFile(doc restoreBaseDoc, storage *gojobkit.StorageObjects, tmpDB string) error {
	parts := doc.SnapshotParts
	if len(parts) == 0 {
		parts = []restoreSnapParts{{SHA256: doc.SnapshotSHA256}}
	}
	f, err := os.OpenFile(tmpDB, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()

	var written int64
	for _, p := range parts {
		if !sha256Pattern.MatchString(p.SHA256) {
			return gojobkit.NewJobError("manifest_invalid")
		}
		partGZ, readErr := storage.Read("objects/"+p.SHA256, engine.MaxBlobBytes)
		if readErr != nil {
			return readErr
		}
		if sha256Hex(partGZ) != p.SHA256 {
			return gojobkit.NewJobError("snapshot_sha256_mismatch")
		}
		rawChunk, gzErr := gunzipBytes(partGZ)
		if gzErr != nil {
			return gojobkit.NewJobError("manifest_invalid")
		}
		if p.RawBytes != nil && len(rawChunk) != *p.RawBytes {
			return gojobkit.NewJobError("snapshot_size_mismatch")
		}
		written += int64(len(rawChunk))
		if written > MaxRestoreDBBytes {
			return gojobkit.NewJobError("snapshot_too_large")
		}
		if _, err := f.Write(rawChunk); err != nil {
			return err
		}
	}
	return f.Close()
}

type restoreDeltaDoc struct {
	Format       string      `json:"format"`
	BaseManifest string      `json:"base_manifest"`
	DeltaSHA256  string      `json:"delta_sha256"`
	DeltaParts   []deltaPart `json:"delta_parts"`
}

func applyDeltaDoc(doc restoreDeltaDoc, storage *gojobkit.StorageObjects, eng *engine.Engine) error {
	shas := make([]string, 0, max(1, len(doc.DeltaParts)))
	if len(doc.DeltaParts) > 0 {
		for _, p := range doc.DeltaParts {
			shas = append(shas, p.SHA256)
		}
	} else {
		shas = append(shas, doc.DeltaSHA256)
	}
	for _, sha := range shas {
		if !sha256Pattern.MatchString(sha) {
			return gojobkit.NewJobError("manifest_invalid")
		}
		deltaGZ, readErr := storage.Read("objects/"+sha, engine.MaxBlobBytes)
		if readErr != nil {
			return readErr
		}
		if sha256Hex(deltaGZ) != sha {
			return gojobkit.NewJobError("delta_sha256_mismatch")
		}
		raw, gzErr := gunzipBytes(deltaGZ)
		if gzErr != nil {
			return gojobkit.NewJobError("manifest_invalid")
		}
		var payload struct {
			Ops []engine.DeltaOp `json:"ops"`
		}
		if err := json.Unmarshal(raw, &payload); err != nil {
			return gojobkit.NewJobError("manifest_invalid")
		}
		if _, err := eng.ApplyDeltaRows(payload.Ops); err != nil {
			return err
		}
	}
	return nil
}

func replaySubsequentDeltas(
	eng *engine.Engine,
	storage *gojobkit.StorageObjects,
	manifestKeys []string,
	latestBase string,
) (int, error) {
	applied := 0
	for _, key := range manifestKeys {
		if key <= latestBase || !deltaManifestPattern.MatchString(key) {
			continue
		}
		deltaRaw, err := storage.Read(key, MaxManifestBytes)
		if err != nil {
			return 0, err
		}
		var deltaDoc restoreDeltaDoc
		if err := json.Unmarshal(deltaRaw, &deltaDoc); err != nil {
			continue
		}
		if deltaDoc.Format != KvManifestFormat || deltaDoc.BaseManifest != latestBase {
			continue
		}
		if err := applyDeltaDoc(deltaDoc, storage, eng); err != nil {
			return 0, err
		}
		applied++
	}
	return applied, nil
}

func stageBaseDatabase(targetDB, latestBase string, storage *gojobkit.StorageObjects) error {
	baseRaw, err := storage.Read(latestBase, MaxManifestBytes)
	if err != nil {
		return err
	}
	var baseDoc restoreBaseDoc
	if err := json.Unmarshal(baseRaw, &baseDoc); err != nil || baseDoc.Format != KvManifestFormat || baseDoc.Kind != "base" {
		return gojobkit.NewJobError("manifest_invalid")
	}
	return restoreBaseFile(baseDoc, storage, targetDB)
}

// buildRestoredDatabase writes the finished store (base, deltas, rebuilt index and backup metadata) to stagingDir/kv.db.
func buildRestoredDatabase(
	stagingDir string,
	storage *gojobkit.StorageObjects,
	manifestKeys []string,
	latestBase string,
) (map[string]any, error) {
	if err := stageBaseDatabase(filepath.Join(stagingDir, "kv.db"), latestBase, storage); err != nil {
		return nil, err
	}
	eng, err := engine.Open(stagingDir, engine.Options{})
	if err != nil {
		return nil, err
	}
	defer func() { _ = eng.Close() }()

	deltasApplied, err := replaySubsequentDeltas(eng, storage, manifestKeys, latestBase)
	if err != nil {
		return nil, err
	}
	integrity, err := eng.RebuildAfterRestore()
	if err != nil {
		return nil, err
	}
	restoredSeq, err := eng.DirtySeq()
	if err != nil {
		return nil, err
	}
	if err := eng.SetMeta("last_base_manifest", latestBase); err != nil {
		return nil, err
	}
	if err := eng.SetMeta("flushed_seq", strconv.FormatInt(restoredSeq, 10)); err != nil {
		return nil, err
	}
	return map[string]any{
		"status":         "restored",
		"base_manifest":  latestBase,
		"deltas_applied": deltasApplied,
		"dirty_seq":      restoredSeq,
		"integrity":      integrity,
	}, eng.Close()
}

// moveRestoredDatabase puts the closed staging database in place as kv.db, the last step of a restore.
func moveRestoredDatabase(stagingDir, dbPath string) error {
	stagedDB := filepath.Join(stagingDir, "kv.db")
	// Closing the last connection folds the WAL into the file; one left behind means that kv.db alone is not whole.
	if _, err := os.Stat(stagedDB + "-wal"); !errors.Is(err, os.ErrNotExist) {
		return errors.New("restored kv.db still has a WAL")
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		if err := os.Remove(dbPath + suffix); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return os.Rename(stagedDB, dbPath)
}

// RestoreFromStorage restores an empty dataDir (or overwrites when force=true) from Storage base + delta manifests.
// kv.db appears only once the restore is complete, so an interrupted one starts over.
func RestoreFromStorage(dataDir string, storage *gojobkit.StorageObjects, force bool) (map[string]any, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	dbPath := filepath.Join(dataDir, "kv.db")
	if !force {
		if _, err := os.Stat(dbPath); err == nil {
			return map[string]any{"status": "already_present", "db_path": dbPath}, nil
		}
	}
	manifestKeys, err := storage.Keys("manifests/")
	if err != nil {
		return nil, err
	}
	sort.Strings(manifestKeys)
	var bases []string
	for _, k := range manifestKeys {
		if baseManifestPattern.MatchString(k) {
			bases = append(bases, k)
		}
	}
	if len(bases) == 0 {
		return map[string]any{"status": "empty_remote", "db_path": dbPath}, nil
	}
	stagingDir := filepath.Join(dataDir, ".tmp-restore")
	if err := os.RemoveAll(stagingDir); err != nil {
		return nil, err
	}
	if err := os.Mkdir(stagingDir, 0o700); err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(stagingDir) }()
	result, err := buildRestoredDatabase(stagingDir, storage, manifestKeys, bases[len(bases)-1])
	if err != nil {
		return nil, err
	}
	if err := moveRestoredDatabase(stagingDir, dbPath); err != nil {
		return nil, err
	}
	return result, nil
}
