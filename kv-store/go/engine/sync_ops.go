package engine

import (
	"database/sql"
	"encoding/base64"
	"os"
	"strconv"
)

// DeltaOp mirrors one operation serialized in a kv-delta-v1 JSON chunk.
type DeltaOp struct {
	Seq         int64   `json:"seq"`
	Namespace   string  `json:"namespace"`
	Key         string  `json:"key"`
	Op          string  `json:"op"`
	ValueBase64 *string `json:"value_base64"`
	BlobSHA256  *string `json:"blob_sha256"`
	ValueSHA256 *string `json:"value_sha256"`
	SizeBytes   int     `json:"size_bytes"`
	UpdatedMs   int64   `json:"updated_ms"`
	FTSText     string  `json:"fts_text"`
}

// SnapshotTo creates a WAL-consistent compacted SQLite backup copy at targetDB and returns its dirty_seq.
func (e *Engine) SnapshotTo(targetDB string) (int64, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	seq, err := e.dirtySeqLocked()
	if err != nil {
		return 0, err
	}
	_ = os.Remove(targetDB)
	if _, err := e.db.Exec("VACUUM INTO ?", targetDB); err != nil {
		return 0, err
	}
	return seq, nil
}

// ChangelogPage returns a bounded page of changelog rows after afterSeq (<= limit rows and <= maxBytes).
func (e *Engine) ChangelogPage(afterSeq int64, limit, maxBytes int) ([]ChangelogRow, error) {
	if limit <= 0 {
		limit = 5000
	}
	if maxBytes <= 0 {
		maxBytes = 16 * 1024 * 1024
	}
	e.mu.Lock()
	rows, err := e.db.Query(
		"SELECT seq, namespace, key, op, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text "+
			"FROM kv_changelog WHERE seq > ? ORDER BY seq ASC LIMIT ?",
		afterSeq, limit,
	)
	if err != nil {
		e.mu.Unlock()
		return nil, err
	}
	var all []ChangelogRow
	for rows.Next() {
		var r ChangelogRow
		var rawVal []byte
		var blobSHA sql.NullString
		var valSHA sql.NullString
		if scanErr := rows.Scan(
			&r.Seq, &r.Namespace, &r.Key, &r.Op, &rawVal, &blobSHA, &valSHA, &r.SizeBytes, &r.UpdatedMs, &r.FTSText,
		); scanErr != nil {
			_ = rows.Close()
			e.mu.Unlock()
			return nil, scanErr
		}
		if blobSHA.Valid {
			r.BlobSHA256 = blobSHA.String
		}
		if valSHA.Valid {
			r.ValueSHA256 = valSHA.String
		}
		if r.Op == "put" && r.BlobSHA256 == "" {
			r.HasValue = true
			if rawVal == nil {
				rawVal = []byte{}
			}
			r.Value = rawVal
		}
		all = append(all, r)
	}
	closeErr := rows.Close()
	rowsErr := rows.Err()
	e.mu.Unlock()
	if closeErr != nil {
		return nil, closeErr
	}
	if rowsErr != nil {
		return nil, rowsErr
	}
	page := make([]ChangelogRow, 0, len(all))
	used := 0
	for _, r := range all {
		rowCost := len(r.Value) + len(r.FTSText) + 256
		if len(page) > 0 && used+rowCost > maxBytes {
			break
		}
		used += rowCost
		page = append(page, r)
	}
	return page, nil
}

// PruneChangelog deletes changelog entries with seq <= throughSeq.
func (e *Engine) PruneChangelog(throughSeq int64) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	_, err := e.db.Exec("DELETE FROM kv_changelog WHERE seq <= ?", throughSeq)
	return err
}

// CommitBaseMeta atomically records base snapshot metadata, marks blobs uploaded, and prunes changelog through snapSeq.
func (e *Engine) CommitBaseMeta(manifestKey string, snapSeq int64, uploadedSHAs []string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if len(uploadedSHAs) > 0 {
		for _, sha := range uploadedSHAs {
			if _, err := tx.Exec("UPDATE kv_blobs SET uploaded = 1 WHERE sha256 = ?", sha); err != nil {
				return err
			}
		}
		if _, err := e.evictLRUBlobsTx(tx, nil); err != nil {
			return err
		}
	}
	seqStr := strconv.FormatInt(snapSeq, 10)
	metaPairs := [][2]string{
		{"last_base_manifest", manifestKey},
		{"last_base_seq", seqStr},
		{"flushed_seq", seqStr},
	}
	for _, kv := range metaPairs {
		if _, err := tx.Exec("INSERT OR REPLACE INTO kv_meta(k, v) VALUES (?, ?)", kv[0], kv[1]); err != nil {
			return err
		}
	}
	if _, err := tx.Exec("DELETE FROM kv_changelog WHERE seq <= ?", snapSeq); err != nil {
		return err
	}
	return tx.Commit()
}

// AdvanceFlushedSeq advances flushed_seq only if last_base_manifest still equals expectedBase.
func (e *Engine) AdvanceFlushedSeq(expectedBase string, newSeq int64) (bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()
	var currentBase string
	if err := tx.QueryRow("SELECT v FROM kv_meta WHERE k = 'last_base_manifest'").Scan(&currentBase); err != nil && err != sql.ErrNoRows {
		return false, err
	}
	if currentBase != expectedBase {
		return false, nil
	}
	var rawFlushed string
	var currentFlushed int64
	if err := tx.QueryRow("SELECT v FROM kv_meta WHERE k = 'flushed_seq'").Scan(&rawFlushed); err == nil {
		currentFlushed, _ = strconv.ParseInt(rawFlushed, 10, 64)
	}
	if newSeq > currentFlushed {
		if _, err := tx.Exec("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('flushed_seq', ?)", strconv.FormatInt(newSeq, 10)); err != nil {
			return false, err
		}
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

// ApplyDeltaRows replays delta operations during empty-disk restore and returns the highest dirty_seq seen. The
// changelog counter follows, so the next write is numbered after every restored operation and not before flushed_seq.
func (e *Engine) ApplyDeltaRows(operations []DeltaOp) (int64, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	maxSeq, err := dirtySeqTx(tx)
	if err != nil {
		return 0, err
	}
	for _, item := range operations {
		if item.Seq > maxSeq {
			maxSeq = item.Seq
		}
		if err := applyOneDeltaOpTx(tx, item); err != nil {
			return 0, err
		}
	}
	if _, err := tx.Exec("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('dirty_seq', ?)", strconv.FormatInt(maxSeq, 10)); err != nil {
		return 0, err
	}
	if err := raiseChangelogCounterTx(tx, maxSeq); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return maxSeq, nil
}

func raiseChangelogCounterTx(tx *sql.Tx, seq int64) error {
	res, err := tx.Exec("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'kv_changelog'", seq)
	if err != nil {
		return err
	}
	if changed, err := res.RowsAffected(); err != nil || changed > 0 {
		return err
	}
	_, err = tx.Exec("INSERT INTO sqlite_sequence(name, seq) VALUES ('kv_changelog', ?)", seq)
	return err
}

func applyOneDeltaOpTx(tx *sql.Tx, item DeltaOp) error {
	if item.Op == "delete" {
		_, err := tx.Exec("DELETE FROM kv_entries WHERE namespace = ? AND key = ?", item.Namespace, item.Key)
		return err
	}
	var valArg any
	var blobArg any
	blobSHA := ""
	if item.BlobSHA256 != nil && *item.BlobSHA256 != "" {
		blobSHA = *item.BlobSHA256
		blobArg = blobSHA
	} else if item.ValueBase64 != nil {
		decoded, err := base64.StdEncoding.DecodeString(*item.ValueBase64)
		if err != nil {
			return err
		}
		valArg = decoded
	}
	valSHA := ""
	if item.ValueSHA256 != nil {
		valSHA = *item.ValueSHA256
	}
	if _, err := tx.Exec(
		"INSERT OR REPLACE INTO kv_entries"+
			"(namespace, key, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "+
			"VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		item.Namespace, item.Key, valArg, blobArg, valSHA, item.SizeBytes, item.UpdatedMs, item.FTSText,
	); err != nil {
		return err
	}
	if blobSHA != "" {
		if _, err := tx.Exec(
			"INSERT OR REPLACE INTO kv_blobs(sha256, size_bytes, local_path, last_access_ms, uploaded) "+
				"VALUES (?, ?, NULL, ?, 1)",
			blobSHA, item.SizeBytes, item.UpdatedMs,
		); err != nil {
			return err
		}
		if _, err := tx.Exec(
			"INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) "+
				"VALUES (?, ?, ?, ?)",
			item.Namespace, blobSHA, item.SizeBytes, item.UpdatedMs,
		); err != nil {
			return err
		}
	}
	return nil
}

// forgetUnbackedBlobsTx drops what a restored store cannot give back: Storage has the bytes of the values the entries
// name, and not those of an upload no entry named yet. Its caller is told they are unknown and uploads them again.
func forgetUnbackedBlobsTx(tx *sql.Tx) error {
	for _, statement := range []string{
		"DELETE FROM kv_namespace_blobs WHERE NOT EXISTS (SELECT 1 FROM kv_entries e " +
			"WHERE e.namespace = kv_namespace_blobs.namespace AND e.blob_sha256 = kv_namespace_blobs.sha256)",
		"DELETE FROM kv_blobs WHERE NOT EXISTS (SELECT 1 FROM kv_entries e WHERE e.blob_sha256 = kv_blobs.sha256)",
		"UPDATE kv_blobs SET local_path = NULL, uploaded = 1",
	} {
		if _, err := tx.Exec(statement); err != nil {
			return err
		}
	}
	return backfillNamespaceBlobsTx(tx)
}

// RebuildAfterRestore keeps the blobs Storage has, verifies SQLite integrity, and rebuilds FTS5 from kv_entries.
func (e *Engine) RebuildAfterRestore() (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	if err := forgetUnbackedBlobsTx(tx); err != nil {
		return "", err
	}
	var integrity string
	if err := tx.QueryRow("PRAGMA integrity_check").Scan(&integrity); err != nil {
		return "", err
	}
	if integrity != "ok" {
		return "", NewKvError("INTERNAL", "KV_RESTORE_INTEGRITY_FAILED", "SQLite integrity check failed: "+integrity)
	}
	if _, err := tx.Exec("DELETE FROM kv_fts"); err != nil {
		return "", err
	}
	if _, err := tx.Exec(
		"INSERT INTO kv_fts(namespace, key, fts_text) " +
			"SELECT namespace, key, fts_text FROM kv_entries WHERE fts_text != ''",
	); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return integrity, nil
}
