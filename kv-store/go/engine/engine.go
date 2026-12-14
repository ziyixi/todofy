// Package engine implements the SQLite WAL KV store, content-addressed blob cache (LRU + lazy fetch), and FTS5 index.
package engine

import (
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"
)

const (
	InlineLimitBytes          = 64 * 1024
	MaxBlobBytes              = 32 * 1024 * 1024
	DefaultMaxLocalBlobBytes  = 5 * 1024 * 1024 * 1024
	DefaultNamespaceQuotaByte = 4 * 1024 * 1024 * 1024
	OrphanBlobTTLMs           = 24 * 3600 * 1000
	SchemaVersion             = "1"
)

var (
	keyPattern    = regexp.MustCompile(`\A[A-Za-z0-9_.:/-]{1,512}\z`)
	prefixPattern = regexp.MustCompile(`\A[A-Za-z0-9_.:/-]{0,512}\z`)
	sha256Pattern = regexp.MustCompile(`\A[0-9a-f]{64}\z`)
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS kv_entries (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    value BLOB,
    blob_sha256 TEXT,
    value_sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    fts_text TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (namespace, key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_kv_entries_blob ON kv_entries(blob_sha256) WHERE blob_sha256 IS NOT NULL;

CREATE TABLE IF NOT EXISTS kv_blobs (
    sha256 TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    local_path TEXT,
    last_access_ms INTEGER NOT NULL,
    uploaded INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS kv_namespace_blobs (
    namespace TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (namespace, sha256)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_kv_ns_blobs_sha ON kv_namespace_blobs(sha256);

CREATE TABLE IF NOT EXISTS kv_changelog (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    op TEXT NOT NULL,
    value BLOB,
    blob_sha256 TEXT,
    value_sha256 TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL,
    fts_text TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS kv_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
) WITHOUT ROWID;

CREATE VIRTUAL TABLE IF NOT EXISTS kv_fts USING fts5(
    namespace UNINDEXED,
    key UNINDEXED,
    fts_text
);
`

// KvError is a structured domain error mapped to AIP-193 RPC errors by the HTTP layer.
type KvError struct {
	Code    string
	Reason  string
	Message string
}

func (e *KvError) Error() string {
	return e.Message
}

// NewKvError builds a *KvError.
func NewKvError(code, reason, message string) *KvError {
	return &KvError{Code: code, Reason: reason, Message: message}
}

// EntryRecord represents one stored record returned by BatchGet or Scan.
type EntryRecord struct {
	Key        string
	Value      []byte
	BlobSHA256 string
	SHA256     string
	SizeBytes  int
	UpdatedMs  int64
}

// IsBlob reports whether value bytes reside in the CAS blob store.
func (r EntryRecord) IsBlob() bool {
	return r.BlobSHA256 != ""
}

// PutSpec describes one entry to upsert in BatchPut.
type PutSpec struct {
	Key        string
	Value      []byte
	BlobSHA256 string
	FTSText    string
}

// BlobStatus reports local presence and namespace-scoped metadata for one blob digest.
type BlobStatus struct {
	SHA256       string
	PresentLocal bool
	Known        bool
	SizeBytes    int
}

// SearchResult is one ranked FTS5 search hit.
type SearchResult struct {
	Key     string
	Snippet string
	Rank    float64
}

// ChangelogRow is one row read from kv_changelog for incremental delta sync.
type ChangelogRow struct {
	Seq         int64
	Namespace   string
	Key         string
	Op          string
	Value       []byte
	HasValue    bool
	BlobSHA256  string
	ValueSHA256 string
	SizeBytes   int
	UpdatedMs   int64
	FTSText     string
}

// LiveBlob describes a blob currently referenced by at least one live entry.
type LiveBlob struct {
	SHA256    string
	SizeBytes int
	LocalPath string
	Uploaded  bool
}

// Options configures an Engine instance.
type Options struct {
	MaxLocalBlobBytes int64
	NamespaceQuotas   map[string]int64
	ClockMs           func() int64
}

// ValidateKey checks key syntax.
func ValidateKey(key string) error {
	if !keyPattern.MatchString(key) {
		return NewKvError("INVALID_ARGUMENT", "KV_INVALID_KEY", "Invalid KV key")
	}
	return nil
}

// ValidatePrefix checks prefix syntax.
func ValidatePrefix(prefix string) error {
	if !prefixPattern.MatchString(prefix) {
		return NewKvError("INVALID_ARGUMENT", "KV_INVALID_PREFIX", "Invalid KV prefix")
	}
	return nil
}

// ValidateSHA256 checks lower-case 64-hex SHA-256 syntax.
func ValidateSHA256(digest string) error {
	if !sha256Pattern.MatchString(digest) {
		return NewKvError("INVALID_ARGUMENT", "KV_INVALID_SHA256", "Invalid SHA-256 digest")
	}
	return nil
}

// FTSLiteralQuery strictly quotes every whitespace-delimited token to prevent FTS5 operator injection.
func FTSLiteralQuery(raw string) (string, error) {
	tokens := strings.Fields(raw)
	if len(tokens) == 0 {
		return "", NewKvError("INVALID_ARGUMENT", "KV_EMPTY_QUERY", "Search query must not be empty")
	}
	escaped := make([]string, len(tokens))
	for i, tok := range tokens {
		escaped[i] = `"` + strings.ReplaceAll(tok, `"`, `""`) + `"`
	}
	return strings.Join(escaped, " "), nil
}

func prefixUpperBound(prefix string) string {
	b := []byte(prefix)
	b[len(b)-1]++
	return string(b)
}

// Engine is a concurrency-safe SQLite WAL KV + CAS blob + FTS5 store.
type Engine struct {
	DataDir           string
	BlobsDir          string
	DBPath            string
	MaxLocalBlobBytes int64
	NamespaceQuotas   map[string]int64

	clockMs func() int64
	mu      sync.Mutex
	db      *sql.DB
}

// Open initializes (or opens) a KvEngine at dataDir.
func Open(dataDir string, opts Options) (*Engine, error) {
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return nil, err
	}
	blobsDir := filepath.Join(dataDir, "blobs")
	if err := os.MkdirAll(blobsDir, 0o755); err != nil {
		return nil, err
	}
	maxLocal := opts.MaxLocalBlobBytes
	if maxLocal <= 0 {
		maxLocal = DefaultMaxLocalBlobBytes
	}
	quotas := make(map[string]int64, len(opts.NamespaceQuotas))
	for k, v := range opts.NamespaceQuotas {
		quotas[k] = v
	}
	clock := opts.ClockMs
	if clock == nil {
		clock = func() int64 { return time.Now().UnixMilli() }
	}
	dbPath := filepath.Join(dataDir, "kv.db")
	e := &Engine{
		DataDir:           dataDir,
		BlobsDir:          blobsDir,
		DBPath:            dbPath,
		MaxLocalBlobBytes: maxLocal,
		NamespaceQuotas:   quotas,
		clockMs:           clock,
	}
	e.CleanupTempFiles()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	e.db = db
	if err := e.initDB(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return e, nil
}

func (e *Engine) initDB() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	pragmas := []string{
		"PRAGMA journal_mode=WAL",
		"PRAGMA synchronous=NORMAL",
		"PRAGMA foreign_keys=ON",
		"PRAGMA busy_timeout=30000",
	}
	for _, stmt := range pragmas {
		if _, err := e.db.Exec(stmt); err != nil {
			return err
		}
	}
	if _, err := e.db.Exec(schemaSQL); err != nil {
		return err
	}
	tx, err := e.db.Begin()
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := backfillNamespaceBlobsTx(tx); err != nil {
		return err
	}
	defaults := [][2]string{
		{"schema_version", SchemaVersion},
		{"dirty_seq", "0"},
		{"flushed_seq", "0"},
		{"last_base_seq", "0"},
	}
	for _, kv := range defaults {
		if _, err := tx.Exec("INSERT OR IGNORE INTO kv_meta(k, v) VALUES (?, ?)", kv[0], kv[1]); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func backfillNamespaceBlobsTx(tx *sql.Tx) error {
	_, err := tx.Exec(
		"INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) " +
			"SELECT namespace, blob_sha256, size_bytes, updated_ms " +
			"FROM kv_entries WHERE blob_sha256 IS NOT NULL",
	)
	return err
}

// Close closes the underlying SQLite connection.
func (e *Engine) Close() error {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.db == nil {
		return nil
	}
	err := e.db.Close()
	e.db = nil
	return err
}

// CleanupTempFiles removes stale `.tmp-*` scratch files or directories left by interrupted operations.
func (e *Engine) CleanupTempFiles() {
	if matches, err := filepath.Glob(filepath.Join(e.DataDir, ".tmp-*")); err == nil {
		for _, candidate := range matches {
			info, statErr := os.Lstat(candidate)
			if statErr != nil {
				continue
			}
			if info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
				_ = os.RemoveAll(candidate)
			} else {
				_ = os.Remove(candidate)
			}
		}
	}
	if matches, err := filepath.Glob(filepath.Join(e.BlobsDir, "*", ".tmp-*")); err == nil {
		for _, candidate := range matches {
			_ = os.Remove(candidate)
		}
	}
}

func (e *Engine) blobPath(sha256 string) string {
	return filepath.Join(e.BlobsDir, sha256[:2], sha256)
}

func (e *Engine) getMetaLocked(key, fallback string) (string, error) {
	var val string
	err := e.db.QueryRow("SELECT v FROM kv_meta WHERE k = ?", key).Scan(&val)
	if err == sql.ErrNoRows {
		return fallback, nil
	}
	if err != nil {
		return "", err
	}
	return val, nil
}

// GetMeta reads a kv_meta string value, returning fallback when absent.
func (e *Engine) GetMeta(key, fallback string) (string, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.getMetaLocked(key, fallback)
}

// SetMeta writes a kv_meta key-value pair.
func (e *Engine) SetMeta(key, value string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	_, err := e.db.Exec("INSERT OR REPLACE INTO kv_meta(k, v) VALUES (?, ?)", key, value)
	return err
}

func (e *Engine) dirtySeqLocked() (int64, error) {
	raw, err := e.getMetaLocked("dirty_seq", "0")
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(raw, 10, 64)
}

// DirtySeq returns the monotonic dirty sequence number.
func (e *Engine) DirtySeq() (int64, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.dirtySeqLocked()
}

// FlushedSeq returns the last durably flushed sequence number.
func (e *Engine) FlushedSeq() (int64, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	raw, err := e.getMetaLocked("flushed_seq", "0")
	if err != nil {
		return 0, err
	}
	return strconv.ParseInt(raw, 10, 64)
}

// SeqPair returns (dirty_seq, flushed_seq) atomically under one lock acquisition.
func (e *Engine) SeqPair() (int64, int64, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	dirty, err := e.dirtySeqLocked()
	if err != nil {
		return 0, 0, err
	}
	rawFlushed, err := e.getMetaLocked("flushed_seq", "0")
	if err != nil {
		return 0, 0, err
	}
	flushed, err := strconv.ParseInt(rawFlushed, 10, 64)
	if err != nil {
		return 0, 0, fmt.Errorf("parse flushed_seq: %w", err)
	}
	return dirty, flushed, nil
}

type queryRower interface {
	QueryRow(query string, args ...any) *sql.Row
}

func namespaceOwnsBlob(q queryRower, namespace, sha256 string) (bool, error) {
	var one int
	err := q.QueryRow(
		"SELECT 1 FROM kv_namespace_blobs WHERE namespace = ? AND sha256 = ? "+
			"UNION ALL SELECT 1 FROM kv_entries WHERE namespace = ? AND blob_sha256 = ? LIMIT 1",
		namespace, sha256, namespace, sha256,
	).Scan(&one)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}
