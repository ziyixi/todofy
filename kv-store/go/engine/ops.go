package engine

import (
	"database/sql"
	"strconv"
	"strings"
)

func (e *Engine) checkNamespaceQuotaTx(tx *sql.Tx, namespace string, deltaBytes int64, claiming map[string]bool) error {
	if deltaBytes <= 0 {
		return nil
	}
	limit, ok := e.NamespaceQuotas[namespace]
	if !ok {
		limit = DefaultNamespaceQuotaByte
	}
	var entryTotal int64
	if err := tx.QueryRow(
		"SELECT COALESCE(SUM(size_bytes), 0) FROM kv_entries WHERE namespace = ?", namespace,
	).Scan(&entryTotal); err != nil {
		return err
	}
	rows, err := tx.Query(
		"SELECT nb.sha256, nb.size_bytes FROM kv_namespace_blobs nb "+
			"WHERE nb.namespace = ? AND NOT EXISTS ("+
			"SELECT 1 FROM kv_entries e WHERE e.namespace = nb.namespace AND e.blob_sha256 = nb.sha256)",
		namespace,
	)
	if err != nil {
		return err
	}
	var stagedBytes int64
	for rows.Next() {
		var sha string
		var sz int64
		if scanErr := rows.Scan(&sha, &sz); scanErr != nil {
			_ = rows.Close()
			return scanErr
		}
		if !claiming[sha] {
			stagedBytes += sz
		}
	}
	if closeErr := rows.Close(); closeErr != nil {
		return closeErr
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if entryTotal+stagedBytes+deltaBytes > limit {
		return NewKvError("RESOURCE_EXHAUSTED", "KV_NAMESPACE_QUOTA_EXCEEDED", "Namespace quota exceeded")
	}
	return nil
}

type preparedPut struct {
	key       string
	value     []byte
	blobSHA   string
	valSHA    string
	sizeBytes int
	ftsText   string
}

func (e *Engine) preparePutEntryTx(tx *sql.Tx, namespace string, spec PutSpec, nowMs int64) (preparedPut, error) {
	if err := ValidateKey(spec.Key); err != nil {
		return preparedPut{}, err
	}
	if spec.BlobSHA256 != "" {
		if err := ValidateSHA256(spec.BlobSHA256); err != nil {
			return preparedPut{}, err
		}
		owns, err := namespaceOwnsBlob(tx, namespace, spec.BlobSHA256)
		if err != nil {
			return preparedPut{}, err
		}
		if !owns {
			return preparedPut{}, NewKvError("NOT_FOUND", "KV_BLOB_NOT_FOUND", "Referenced blob "+spec.BlobSHA256+" not found")
		}
		var blobSize int
		if err := tx.QueryRow("SELECT size_bytes FROM kv_blobs WHERE sha256 = ?", spec.BlobSHA256).Scan(&blobSize); err != nil {
			if err == sql.ErrNoRows {
				return preparedPut{}, NewKvError("NOT_FOUND", "KV_BLOB_NOT_FOUND", "Referenced blob "+spec.BlobSHA256+" not found")
			}
			return preparedPut{}, err
		}
		return preparedPut{
			key:       spec.Key,
			blobSHA:   spec.BlobSHA256,
			valSHA:    spec.BlobSHA256,
			sizeBytes: blobSize,
			ftsText:   spec.FTSText,
		}, nil
	}
	raw := spec.Value
	if raw == nil {
		raw = []byte{}
	}
	if len(raw) > MaxBlobBytes {
		return preparedPut{}, NewKvError("INVALID_ARGUMENT", "KV_VALUE_TOO_LARGE", "Value exceeds 32 MiB limit")
	}
	sha := sha256Hex(raw)
	if len(raw) > InlineLimitBytes {
		rel, err := e.writeBlobFile(sha, raw)
		if err != nil {
			return preparedPut{}, err
		}
		keepUp := 0
		var prev int
		if scanErr := tx.QueryRow("SELECT uploaded FROM kv_blobs WHERE sha256 = ?", sha).Scan(&prev); scanErr == nil && prev == 1 {
			keepUp = 1
		}
		if _, err := tx.Exec(
			"INSERT OR REPLACE INTO kv_blobs(sha256, size_bytes, local_path, last_access_ms, uploaded) VALUES (?, ?, ?, ?, ?)",
			sha, len(raw), rel, nowMs, keepUp,
		); err != nil {
			return preparedPut{}, err
		}
		if _, err := tx.Exec(
			"INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) VALUES (?, ?, ?, ?)",
			namespace, sha, len(raw), nowMs,
		); err != nil {
			return preparedPut{}, err
		}
		return preparedPut{
			key:       spec.Key,
			blobSHA:   sha,
			valSHA:    sha,
			sizeBytes: len(raw),
			ftsText:   spec.FTSText,
		}, nil
	}
	return preparedPut{
		key:       spec.Key,
		value:     raw,
		valSHA:    sha,
		sizeBytes: len(raw),
		ftsText:   spec.FTSText,
	}, nil
}

// BatchPut atomically upserts up to 128 entries in namespace and returns (written, dirtySeq).
func (e *Engine) BatchPut(namespace string, entries []PutSpec) (int, int64, error) {
	if len(entries) > 128 {
		return 0, 0, NewKvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 entries per batch")
	}
	nowMs := e.clockMs()
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()
	prepared := make([]preparedPut, 0, len(entries))
	for _, spec := range entries {
		p, prepErr := e.preparePutEntryTx(tx, namespace, spec, nowMs)
		if prepErr != nil {
			return 0, 0, prepErr
		}
		prepared = append(prepared, p)
	}
	if err := e.verifyBatchQuotaTx(tx, namespace, prepared); err != nil {
		return 0, 0, err
	}
	lastSeq, err := dirtySeqTx(tx)
	if err != nil {
		return 0, 0, err
	}
	spilled := make(map[string]bool)
	for _, p := range prepared {
		if p.blobSHA != "" {
			spilled[p.blobSHA] = true
		}
		seq, writeErr := writePreparedEntryTx(tx, namespace, p, nowMs, lastSeq)
		if writeErr != nil {
			return 0, 0, writeErr
		}
		lastSeq = seq
	}
	if _, err := tx.Exec("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('dirty_seq', ?)", strconv.FormatInt(lastSeq, 10)); err != nil {
		return 0, 0, err
	}
	if len(spilled) > 0 {
		if _, err := e.evictLRUBlobsTx(tx, spilled); err != nil {
			return 0, 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return len(prepared), lastSeq, nil
}

func (e *Engine) verifyBatchQuotaTx(tx *sql.Tx, namespace string, prepared []preparedPut) error {
	existingSizes := make(map[string]int64, len(prepared))
	for _, p := range prepared {
		var sz int64
		if err := tx.QueryRow(
			"SELECT size_bytes FROM kv_entries WHERE namespace = ? AND key = ?", namespace, p.key,
		).Scan(&sz); err == nil {
			existingSizes[p.key] = sz
		}
	}
	var netDelta int64
	claiming := make(map[string]bool)
	for _, p := range prepared {
		netDelta += int64(p.sizeBytes) - existingSizes[p.key]
		if p.blobSHA != "" {
			claiming[p.blobSHA] = true
		}
	}
	return e.checkNamespaceQuotaTx(tx, namespace, netDelta, claiming)
}

func dirtySeqTx(tx *sql.Tx) (int64, error) {
	var raw string
	err := tx.QueryRow("SELECT v FROM kv_meta WHERE k = 'dirty_seq'").Scan(&raw)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(raw, 10, 64)
}

func writePreparedEntryTx(tx *sql.Tx, namespace string, p preparedPut, nowMs, fallbackSeq int64) (int64, error) {
	var valArg any
	var blobArg any
	if p.blobSHA != "" {
		blobArg = p.blobSHA
	} else {
		valArg = p.value
	}
	if _, err := tx.Exec(
		"INSERT OR REPLACE INTO kv_entries"+
			"(namespace, key, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "+
			"VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		namespace, p.key, valArg, blobArg, p.valSHA, p.sizeBytes, nowMs, p.ftsText,
	); err != nil {
		return 0, err
	}
	if _, err := tx.Exec("DELETE FROM kv_fts WHERE namespace = ? AND key = ?", namespace, p.key); err != nil {
		return 0, err
	}
	if p.ftsText != "" {
		if _, err := tx.Exec("INSERT INTO kv_fts(namespace, key, fts_text) VALUES (?, ?, ?)", namespace, p.key, p.ftsText); err != nil {
			return 0, err
		}
	}
	res, err := tx.Exec(
		"INSERT INTO kv_changelog"+
			"(namespace, key, op, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "+
			"VALUES (?, ?, 'put', ?, ?, ?, ?, ?, ?)",
		namespace, p.key, valArg, blobArg, p.valSHA, p.sizeBytes, nowMs, p.ftsText,
	)
	if err != nil {
		return 0, err
	}
	if id, idErr := res.LastInsertId(); idErr == nil && id > 0 {
		return id, nil
	}
	return fallbackSeq, nil
}

// BatchGet reads up to 128 keys in namespace and returns (foundItems, missingKeys).
func (e *Engine) BatchGet(namespace string, keys []string) ([]EntryRecord, []string, error) {
	if len(keys) > 128 {
		return nil, nil, NewKvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 keys per batch")
	}
	for _, k := range keys {
		if err := ValidateKey(k); err != nil {
			return nil, nil, err
		}
	}
	items := make([]EntryRecord, 0, len(keys))
	missing := make([]string, 0)
	e.mu.Lock()
	defer e.mu.Unlock()
	for _, key := range keys {
		var rec EntryRecord
		var rawVal []byte
		var blobSHA sql.NullString
		err := e.db.QueryRow(
			"SELECT key, value, blob_sha256, value_sha256, size_bytes, updated_ms "+
				"FROM kv_entries WHERE namespace = ? AND key = ?",
			namespace, key,
		).Scan(&rec.Key, &rawVal, &blobSHA, &rec.SHA256, &rec.SizeBytes, &rec.UpdatedMs)
		if err == sql.ErrNoRows {
			missing = append(missing, key)
			continue
		}
		if err != nil {
			return nil, nil, err
		}
		if blobSHA.Valid {
			rec.BlobSHA256 = blobSHA.String
		} else {
			rec.Value = rawVal
		}
		items = append(items, rec)
	}
	return items, missing, nil
}

// BatchDelete removes up to 128 keys in namespace and returns (deletedCount, dirtySeq).
func (e *Engine) BatchDelete(namespace string, keys []string) (int, int64, error) {
	if len(keys) > 128 {
		return 0, 0, NewKvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 keys per batch")
	}
	for _, k := range keys {
		if err := ValidateKey(k); err != nil {
			return 0, 0, err
		}
	}
	nowMs := e.clockMs()
	e.mu.Lock()
	defer e.mu.Unlock()
	tx, err := e.db.Begin()
	if err != nil {
		return 0, 0, err
	}
	defer func() { _ = tx.Rollback() }()
	deleted := 0
	lastSeq, err := dirtySeqTx(tx)
	if err != nil {
		return 0, 0, err
	}
	for _, key := range keys {
		res, delErr := tx.Exec("DELETE FROM kv_entries WHERE namespace = ? AND key = ?", namespace, key)
		if delErr != nil {
			return 0, 0, delErr
		}
		affected, _ := res.RowsAffected()
		if affected > 0 {
			deleted++
			if _, err := tx.Exec("DELETE FROM kv_fts WHERE namespace = ? AND key = ?", namespace, key); err != nil {
				return 0, 0, err
			}
			logRes, logErr := tx.Exec(
				"INSERT INTO kv_changelog"+
					"(namespace, key, op, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "+
					"VALUES (?, ?, 'delete', NULL, NULL, NULL, 0, ?, '')",
				namespace, key, nowMs,
			)
			if logErr != nil {
				return 0, 0, logErr
			}
			if id, idErr := logRes.LastInsertId(); idErr == nil && id > 0 {
				lastSeq = id
			}
		}
	}
	if deleted > 0 {
		if _, err := tx.Exec("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('dirty_seq', ?)", strconv.FormatInt(lastSeq, 10)); err != nil {
			return 0, 0, err
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, 0, err
	}
	return deleted, lastSeq, nil
}

// ScanOptions parameterizes key-ordered pagination in Scan.
type ScanOptions struct {
	Prefix        string
	Cursor        string
	Limit         int
	IncludeValues bool
}

// Scan returns a page of records in ascending key order and the next exclusive cursor (empty if exhausted).
func (e *Engine) Scan(namespace string, opts ScanOptions) ([]EntryRecord, string, error) {
	if err := ValidatePrefix(opts.Prefix); err != nil {
		return nil, "", err
	}
	if opts.Cursor != "" {
		if err := ValidateKey(opts.Cursor); err != nil {
			return nil, "", err
		}
	}
	capped := opts.Limit
	if capped <= 0 {
		capped = 100
	} else if capped > 500 {
		capped = 500
	}
	clauses := []string{"namespace = ?"}
	params := []any{namespace}
	if opts.Prefix != "" {
		clauses = append(clauses, "key >= ? AND key < ?")
		params = append(params, opts.Prefix, prefixUpperBound(opts.Prefix))
	}
	if opts.Cursor != "" {
		clauses = append(clauses, "key > ?")
		params = append(params, opts.Cursor)
	}
	query := "SELECT key, value, blob_sha256, value_sha256, size_bytes, updated_ms FROM kv_entries WHERE " +
		strings.Join(clauses, " AND ") + " ORDER BY key ASC LIMIT ?"
	params = append(params, capped+1)
	e.mu.Lock()
	rows, err := e.db.Query(query, params...)
	if err != nil {
		e.mu.Unlock()
		return nil, "", err
	}
	var all []EntryRecord
	for rows.Next() {
		var rec EntryRecord
		var rawVal []byte
		var blobSHA sql.NullString
		if scanErr := rows.Scan(&rec.Key, &rawVal, &blobSHA, &rec.SHA256, &rec.SizeBytes, &rec.UpdatedMs); scanErr != nil {
			_ = rows.Close()
			e.mu.Unlock()
			return nil, "", scanErr
		}
		if blobSHA.Valid {
			rec.BlobSHA256 = blobSHA.String
		} else if opts.IncludeValues {
			rec.Value = rawVal
		}
		all = append(all, rec)
	}
	closeErr := rows.Close()
	rowsErr := rows.Err()
	e.mu.Unlock()
	if closeErr != nil {
		return nil, "", closeErr
	}
	if rowsErr != nil {
		return nil, "", rowsErr
	}
	hasMore := len(all) > capped
	if hasMore {
		all = all[:capped]
	}
	nextCursor := ""
	if hasMore && len(all) > 0 {
		nextCursor = all[len(all)-1].Key
	}
	return all, nextCursor, nil
}

// SearchText performs a literal-quoted FTS5 full-text search within namespace (optionally scoped by prefix).
func (e *Engine) SearchText(namespace, query, prefix string, limit int) ([]SearchResult, error) {
	if err := ValidatePrefix(prefix); err != nil {
		return nil, err
	}
	quoted, err := FTSLiteralQuery(query)
	if err != nil {
		return nil, err
	}
	capped := limit
	if capped <= 0 {
		capped = 20
	} else if capped > 100 {
		capped = 100
	}
	clauses := []string{"kv_fts MATCH ?", "namespace = ?"}
	params := []any{quoted, namespace}
	if prefix != "" {
		clauses = append(clauses, "key >= ? AND key < ?")
		params = append(params, prefix, prefixUpperBound(prefix))
	}
	stmt := "SELECT key, snippet(kv_fts, 2, '[', ']', '...', 18) AS snippet, bm25(kv_fts) AS rank " +
		"FROM kv_fts WHERE " + strings.Join(clauses, " AND ") + " ORDER BY rank ASC, key ASC LIMIT ?"
	params = append(params, capped)
	e.mu.Lock()
	rows, err := e.db.Query(stmt, params...)
	if err != nil {
		e.mu.Unlock()
		return nil, err
	}
	var hits []SearchResult
	for rows.Next() {
		var h SearchResult
		if scanErr := rows.Scan(&h.Key, &h.Snippet, &h.Rank); scanErr != nil {
			_ = rows.Close()
			e.mu.Unlock()
			return nil, scanErr
		}
		hits = append(hits, h)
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
	return hits, nil
}
