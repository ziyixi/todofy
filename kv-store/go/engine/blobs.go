package engine

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"os"
	"path/filepath"
)

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func (e *Engine) writeBlobFile(digest string, data []byte) (string, error) {
	target := e.blobPath(digest)
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return "", err
	}
	if _, err := os.Stat(target); err != nil {
		tmp, createErr := os.CreateTemp(filepath.Dir(target), ".tmp-*")
		if createErr != nil {
			return "", createErr
		}
		tmpName := tmp.Name()
		if _, writeErr := tmp.Write(data); writeErr != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpName)
			return "", writeErr
		}
		if closeErr := tmp.Close(); closeErr != nil {
			_ = os.Remove(tmpName)
			return "", closeErr
		}
		if renameErr := os.Rename(tmpName, target); renameErr != nil {
			_ = os.Remove(tmpName)
			return "", renameErr
		}
	}
	rel, err := filepath.Rel(e.DataDir, target)
	if err != nil {
		return "", err
	}
	return filepath.ToSlash(rel), nil
}

func (e *Engine) evictLRUBlobsTx(tx *sql.Tx, protect map[string]bool) (int, error) {
	var total int64
	if err := tx.QueryRow(
		"SELECT COALESCE(SUM(size_bytes), 0) FROM kv_blobs WHERE local_path IS NOT NULL",
	).Scan(&total); err != nil {
		return 0, err
	}
	if total <= e.MaxLocalBlobBytes {
		return 0, nil
	}
	rows, err := tx.Query(
		"SELECT sha256, size_bytes, local_path FROM kv_blobs " +
			"WHERE local_path IS NOT NULL AND uploaded = 1 " +
			"ORDER BY last_access_ms ASC, sha256 ASC",
	)
	if err != nil {
		return 0, err
	}
	type candidate struct {
		sha       string
		sizeBytes int64
		relPath   string
	}
	var cands []candidate
	for rows.Next() {
		var c candidate
		if scanErr := rows.Scan(&c.sha, &c.sizeBytes, &c.relPath); scanErr != nil {
			_ = rows.Close()
			return 0, scanErr
		}
		cands = append(cands, c)
	}
	if closeErr := rows.Close(); closeErr != nil {
		return 0, closeErr
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	evicted := 0
	for _, c := range cands {
		if total <= e.MaxLocalBlobBytes {
			break
		}
		if protect[c.sha] {
			continue
		}
		_ = os.Remove(filepath.Join(e.DataDir, filepath.FromSlash(c.relPath)))
		if _, err := tx.Exec("UPDATE kv_blobs SET local_path = NULL WHERE sha256 = ?", c.sha); err != nil {
			return evicted, err
		}
		total -= c.sizeBytes
		evicted++
	}
	return evicted, nil
}

// PutBlob verifies SHA-256 and size bounds, enforces namespace quota, stores the blob on disk, and updates SQLite.
func (e *Engine) PutBlob(digest string, data []byte, namespace string, uploaded bool) (int, error) {
	if err := ValidateSHA256(digest); err != nil {
		return 0, err
	}
	if len(data) > MaxBlobBytes {
		return 0, NewKvError("INVALID_ARGUMENT", "KV_BLOB_TOO_LARGE", "Blob exceeds 32 MiB limit")
	}
	if sha256Hex(data) != digest {
		return 0, NewKvError("INVALID_ARGUMENT", "KV_BLOB_SHA256_MISMATCH", "Blob SHA-256 mismatch")
	}
	nowMs := e.clockMs()
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	if namespace != "" {
		owns, ownErr := namespaceOwnsBlob(tx, namespace, digest)
		if ownErr != nil {
			return 0, ownErr
		}
		if !owns {
			if quotaErr := e.checkNamespaceQuotaTx(tx, namespace, int64(len(data)), nil); quotaErr != nil {
				return 0, quotaErr
			}
		}
	}
	rel, err := e.writeBlobFile(digest, data)
	if err != nil {
		return 0, err
	}
	keepUploaded := 0
	if uploaded {
		keepUploaded = 1
	} else {
		var prev int
		if scanErr := tx.QueryRow("SELECT uploaded FROM kv_blobs WHERE sha256 = ?", digest).Scan(&prev); scanErr == nil && prev == 1 {
			keepUploaded = 1
		}
	}
	if _, err := tx.Exec(
		"INSERT OR REPLACE INTO kv_blobs(sha256, size_bytes, local_path, last_access_ms, uploaded) VALUES (?, ?, ?, ?, ?)",
		digest, len(data), rel, nowMs, keepUploaded,
	); err != nil {
		return 0, err
	}
	if namespace != "" {
		if _, err := tx.Exec(
			"INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) VALUES (?, ?, ?, ?)",
			namespace, digest, len(data), nowMs,
		); err != nil {
			return 0, err
		}
	}
	if _, err := e.evictLRUBlobsTx(tx, map[string]bool{digest: true}); err != nil {
		return 0, err
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return len(data), nil
}

// MarkBlobsUploaded marks digests as backed up remotely and evicts LRU blobs over MaxLocalBlobBytes.
func (e *Engine) MarkBlobsUploaded(digests []string) error {
	if len(digests) == 0 {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	for _, sha := range digests {
		if _, err := tx.Exec("UPDATE kv_blobs SET uploaded = 1 WHERE sha256 = ?", sha); err != nil {
			return err
		}
	}
	if _, err := e.evictLRUBlobsTx(tx, nil); err != nil {
		return err
	}
	return tx.Commit()
}

// BlobFetcher lazily retrieves a content-addressed blob from remote Storage by its SHA-256 digest.
type BlobFetcher func(sha256 string) ([]byte, error)

// GetBlob reads a blob from local disk or lazily fetches it via fetcher without holding e.mu across network I/O.
// Returns (nil, nil) when the blob is unknown to the namespace or unavailable without a fetcher.
func (e *Engine) GetBlob(digest, namespace string, fetcher BlobFetcher) ([]byte, error) {
	if err := ValidateSHA256(digest); err != nil {
		return nil, err
	}
	data, known, err := e.readLocalBlob(digest, namespace)
	if err != nil || !known || data != nil {
		return data, err
	}
	if fetcher == nil {
		return nil, nil
	}
	fetched, err := fetcher(digest)
	if err != nil {
		return nil, err
	}
	if sha256Hex(fetched) != digest {
		return nil, NewKvError("INTERNAL", "KV_REMOTE_BLOB_CORRUPT", "Remote blob failed SHA-256 verification")
	}
	if _, err := e.PutBlob(digest, fetched, "", true); err != nil {
		return nil, err
	}
	return fetched, nil
}

func (e *Engine) readLocalBlob(digest, namespace string) ([]byte, bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if namespace != "" {
		owns, err := namespaceOwnsBlob(e.db, namespace, digest)
		if err != nil || !owns {
			return nil, false, err
		}
	}
	var sizeBytes int
	var localPath sql.NullString
	var uploaded int
	err := e.db.QueryRow(
		"SELECT size_bytes, local_path, uploaded FROM kv_blobs WHERE sha256 = ?", digest,
	).Scan(&sizeBytes, &localPath, &uploaded)
	if err == sql.ErrNoRows {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	if !localPath.Valid {
		return nil, true, nil
	}
	diskPath := filepath.Join(e.DataDir, filepath.FromSlash(localPath.String))
	data, readErr := os.ReadFile(diskPath)
	if readErr == nil {
		_, _ = e.db.Exec("UPDATE kv_blobs SET last_access_ms = ? WHERE sha256 = ?", e.clockMs(), digest)
		return data, true, nil
	}
	_, _ = e.db.Exec("UPDATE kv_blobs SET local_path = NULL WHERE sha256 = ?", digest)
	return nil, true, nil
}

// StatBlobs returns presence and metadata for up to 128 SHA-256 digests, scoped to namespace when non-empty.
func (e *Engine) StatBlobs(digests []string, namespace string) ([]BlobStatus, error) {
	if len(digests) > 128 {
		return nil, NewKvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 blobs per stat")
	}
	for _, sha := range digests {
		if err := ValidateSHA256(sha); err != nil {
			return nil, err
		}
	}
	results := make([]BlobStatus, 0, len(digests))
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, sha := range digests {
		if namespace != "" {
			owns, err := namespaceOwnsBlob(e.db, namespace, sha)
			if err != nil {
				return nil, err
			}
			if !owns {
				results = append(results, BlobStatus{SHA256: sha})
				continue
			}
		}
		var sizeBytes int
		var localPath sql.NullString
		err := e.db.QueryRow("SELECT size_bytes, local_path FROM kv_blobs WHERE sha256 = ?", sha).Scan(&sizeBytes, &localPath)
		if err == sql.ErrNoRows {
			results = append(results, BlobStatus{SHA256: sha})
			continue
		}
		if err != nil {
			return nil, err
		}
		present := false
		if localPath.Valid {
			if info, statErr := os.Stat(filepath.Join(e.DataDir, filepath.FromSlash(localPath.String))); statErr == nil && !info.IsDir() {
				present = true
			}
		}
		results = append(results, BlobStatus{
			SHA256:       sha,
			PresentLocal: present,
			Known:        true,
			SizeBytes:    sizeBytes,
		})
	}
	return results, nil
}

// PruneOrphanBlobs removes unreferenced staging blobs older than maxAgeMs from disk and metadata tables.
func (e *Engine) PruneOrphanBlobs(maxAgeMs int64) (int, error) {
	if maxAgeMs <= 0 {
		maxAgeMs = OrphanBlobTTLMs
	}
	cutoff := e.clockMs() - maxAgeMs
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()
	rows, err := tx.Query(
		"SELECT b.sha256, b.local_path FROM kv_blobs b "+
			"WHERE b.last_access_ms <= ? "+
			"  AND NOT EXISTS (SELECT 1 FROM kv_entries e WHERE e.blob_sha256 = b.sha256) "+
			"  AND NOT EXISTS (SELECT 1 FROM kv_changelog c WHERE c.blob_sha256 = b.sha256)",
		cutoff,
	)
	if err != nil {
		return 0, err
	}
	type orphan struct {
		sha       string
		localPath sql.NullString
	}
	var orphans []orphan
	for rows.Next() {
		var o orphan
		if scanErr := rows.Scan(&o.sha, &o.localPath); scanErr != nil {
			_ = rows.Close()
			return 0, scanErr
		}
		orphans = append(orphans, o)
	}
	if closeErr := rows.Close(); closeErr != nil {
		return 0, closeErr
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	for _, o := range orphans {
		if o.localPath.Valid {
			_ = os.Remove(filepath.Join(e.DataDir, filepath.FromSlash(o.localPath.String)))
		}
		if _, err := tx.Exec("DELETE FROM kv_namespace_blobs WHERE sha256 = ?", o.sha); err != nil {
			return 0, err
		}
		if _, err := tx.Exec("DELETE FROM kv_blobs WHERE sha256 = ?", o.sha); err != nil {
			return 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return len(orphans), nil
}

// LiveBlobs returns all blobs referenced by live entries, ordered by SHA-256 ascending.
func (e *Engine) LiveBlobs() ([]LiveBlob, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	rows, err := e.db.Query(
		"SELECT b.sha256, b.size_bytes, b.local_path, b.uploaded FROM kv_blobs b " +
			"WHERE EXISTS (SELECT 1 FROM kv_entries e WHERE e.blob_sha256 = b.sha256) " +
			"ORDER BY b.sha256 ASC",
	)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []LiveBlob
	for rows.Next() {
		var b LiveBlob
		var localPath sql.NullString
		var uploaded int
		if err := rows.Scan(&b.SHA256, &b.SizeBytes, &localPath, &uploaded); err != nil {
			return nil, err
		}
		if localPath.Valid {
			b.LocalPath = localPath.String
		}
		b.Uploaded = uploaded != 0
		out = append(out, b)
	}
	return out, rows.Err()
}
