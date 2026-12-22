package gojobkit

import (
	"bytes"
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"regexp"
	"time"
)

const (
	ContentHashBlockSize = 4 << 20
	BatchMaxObjects      = 32
	BatchMaxBytes        = 24 << 20
	BatchHeaderSoftLimit = 7600
	BatchHeaderHardLimit = 8192
	ListPageSize         = 100
	MaxListPages         = 2000

	CleanupManifestFormat = "storage-cleanup-v1"
)

var storageOriginPattern = regexp.MustCompile(`\A(?:https://[a-z0-9.-]+|http://127\.0\.0\.1:\d+)\z`)

// ContentHash computes Dropbox's content hash: SHA-256 of the concatenated SHA-256 of each 4 MiB block.
func ContentHash(data []byte) string {
	outer := sha256.New()
	for start := 0; start < len(data); start += ContentHashBlockSize {
		end := min(start+ContentHashBlockSize, len(data))
		blockSum := sha256.Sum256(data[start:end])
		outer.Write(blockSum[:])
	}
	return hex.EncodeToString(outer.Sum(nil))
}

// ObjectMeta holds one object's metadata as returned by /api/storage/v1/list.
type ObjectMeta struct {
	Key         string `json:"key"`
	Revision    string `json:"revision"`
	SizeBytes   int64  `json:"size_bytes"`
	ContentHash string `json:"content_hash"`
}

// CleanupRoot names one active retention root preserved in a storage-cleanup-v1 manifest.
type CleanupRoot struct {
	Namespace string `json:"namespace"`
	Key       string `json:"key"`
	Revision  string `json:"revision"`
}

// CleanupManifest is the payload published to `.storage-cleanup/<manifest_id>.json`.
type CleanupManifest struct {
	Format     string        `json:"format"`
	ManifestID string        `json:"manifest_id"`
	Namespace  string        `json:"namespace"`
	CreatedAt  string        `json:"created_at"`
	Roots      []CleanupRoot `json:"roots"`
	Entries    []ObjectMeta  `json:"entries"`
}

// StorageOptions configures a StorageObjects client.
type StorageOptions struct {
	Timeout  time.Duration
	Attempts int
	// Deadline bounds one call with all its attempts and the waits between them; 0 is no bound.
	Deadline  time.Duration
	Sleep     func(time.Duration)
	Transport Transport
}

type batchEntry struct {
	Key         string `json:"key"`
	SizeBytes   int    `json:"size_bytes"`
	ContentHash string `json:"content_hash"`
}

type queuedObject struct {
	entry batchEntry
	data  []byte
}

// StorageObjects talks to one Storage namespace through its machine routes (contracts/storage-objects-v1).
type StorageObjects struct {
	Origin       string
	Key          string
	Timeout      time.Duration
	Attempts     int
	Deadline     time.Duration
	Sleep        func(time.Duration)
	Transport    Transport
	ProvenBackup string
	Objects      int
	Bytes        int64
	Batches      int
	Reads        int
	ReadBytes    int64

	pending []queuedObject
}

var reportKeyPattern = regexp.MustCompile(`\A[0-9a-fA-F]{64}\z`)

// StorageKey derives a namespace's application key from the Fleet report key, which a backup job holds anyway, so that no
// other key is kept (HKDF-SHA256 with an empty salt; storage/deploy/deploy-vars.mjs derives the same). The info string is
// the namespace's own.
func StorageKey(reportKey, info string) (string, error) {
	if !reportKeyPattern.MatchString(reportKey) {
		return "", NewJobError("report_key_invalid")
	}
	secret, err := hex.DecodeString(reportKey)
	if err != nil {
		return "", err
	}
	key, err := hkdf.Key(sha256.New, secret, nil, info, sha256.Size)
	if err != nil {
		return "", err
	}
	return "sto_" + base64.RawURLEncoding.EncodeToString(key), nil
}

// NewStorageObjects constructs a StorageObjects client after checking the origin shape.
func NewStorageObjects(origin, key string, opts StorageOptions) (*StorageObjects, error) {
	if !storageOriginPattern.MatchString(origin) {
		return nil, NewJobError("storage_origin_invalid")
	}
	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	attempts := opts.Attempts
	if attempts == 0 {
		attempts = DefaultAttempts
	}
	return &StorageObjects{
		Origin:    origin,
		Key:       key,
		Timeout:   timeout,
		Attempts:  attempts,
		Deadline:  opts.Deadline,
		Sleep:     opts.Sleep,
		Transport: opts.Transport,
	}, nil
}

func (s *StorageObjects) call(method, path string, body []byte, extraHeaders map[string]string, limit int) Response {
	headers := make(map[string]string, len(extraHeaders)+1)
	headers["Authorization"] = "Bearer " + s.Key
	for k, v := range extraHeaders {
		headers[k] = v
	}
	if limit <= 0 {
		limit = 1 << 16
	}
	ctx := context.Background()
	if s.Deadline > 0 {
		limited, cancel := context.WithTimeout(ctx, s.Deadline)
		defer cancel()
		ctx = limited
	}
	resp, _ := RequestContext(ctx, s.Origin+path, RequestOptions{
		Method:    method,
		Headers:   headers,
		Body:      body,
		Timeout:   s.Timeout,
		Limit:     limit,
		Attempts:  s.Attempts,
		Sleep:     s.Sleep,
		Transport: s.Transport,
	})
	return resp
}

// Put queues a non-empty object for create-only batch upload, flushing first when batch bounds would be exceeded.
func (s *StorageObjects) Put(key string, data []byte) error {
	return s.putInternal(key, data, false)
}

// PutAlone flushes queued objects and uploads this object alone in its own batch (for manifests written last).
func (s *StorageObjects) PutAlone(key string, data []byte) error {
	return s.putInternal(key, data, true)
}

func (s *StorageObjects) putInternal(key string, data []byte, alone bool) error {
	if len(data) == 0 {
		return NewJobError("object_empty")
	}
	item := queuedObject{
		entry: batchEntry{
			Key:         key,
			SizeBytes:   len(data),
			ContentHash: ContentHash(data),
		},
		data: data,
	}
	if alone {
		if err := s.Flush(); err != nil {
			return err
		}
		s.pending = append(s.pending, item)
		return s.Flush()
	}
	if len(s.pending) > 0 {
		pendingBytes := 0
		for _, q := range s.pending {
			pendingBytes += len(q.data)
		}
		candidate := make([]queuedObject, len(s.pending)+1)
		copy(candidate, s.pending)
		candidate[len(s.pending)] = item
		if len(s.pending) >= BatchMaxObjects ||
			pendingBytes+len(data) > BatchMaxBytes ||
			len(buildBatchHeader(candidate)) > BatchHeaderSoftLimit {
			if err := s.Flush(); err != nil {
				return err
			}
		}
	}
	s.pending = append(s.pending, item)
	return nil
}

func buildBatchHeader(items []queuedObject) string {
	var body bytes.Buffer
	entries := make([]batchEntry, len(items))
	for i, item := range items {
		entries[i] = item.entry
		body.Write(item.data)
	}
	doc := struct {
		Objects     []batchEntry `json:"objects"`
		ContentHash string       `json:"content_hash"`
	}{
		Objects:     entries,
		ContentHash: ContentHash(body.Bytes()),
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(doc)
	return string(bytes.TrimSuffix(out.Bytes(), []byte("\n")))
}

// Flush sends any queued objects in one create-only batch POST /api/storage/v1/content request.
func (s *StorageObjects) Flush() error {
	if len(s.pending) == 0 {
		return nil
	}
	items := s.pending
	s.pending = nil
	var body bytes.Buffer
	for _, item := range items {
		body.Write(item.data)
	}
	header := buildBatchHeader(items)
	if len(header) > BatchHeaderHardLimit {
		return NewJobError("batch_header_too_large")
	}
	answer := s.call(
		http.MethodPost,
		"/api/storage/v1/content",
		body.Bytes(),
		map[string]string{
			"Content-Type":    "application/octet-stream",
			"X-Storage-Batch": header,
		},
		1<<16,
	)
	if answer.Status != http.StatusOK {
		if answer.Status != 0 {
			return NewJobError("upload_refused")
		}
		return NewJobError("upload_unreachable")
	}
	s.Objects += len(items)
	s.Bytes += int64(body.Len())
	s.Batches++
	return nil
}

// SubmitCleanupManifest serializes a storage-cleanup-v1 manifest and uploads it alone at `.storage-cleanup/<id>.json`.
func (s *StorageObjects) SubmitCleanupManifest(manifest CleanupManifest) (string, error) {
	if manifest.ManifestID == "" || manifest.Namespace == "" || len(manifest.Entries) == 0 {
		return "", NewJobError("cleanup_invalid")
	}
	if manifest.Format == "" {
		manifest.Format = CleanupManifestFormat
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(manifest); err != nil {
		return "", NewJobError("cleanup_invalid")
	}
	payload := bytes.TrimSuffix(out.Bytes(), []byte("\n"))
	key := ".storage-cleanup/" + manifest.ManifestID + ".json"
	if err := s.PutAlone(key, payload); err != nil {
		return "", err
	}
	return key, nil
}

func (s *StorageObjects) listPages(prefix string) ([]map[string]any, error) {
	var found []map[string]any
	cursor := ""
	for range MaxListPages {
		reqBody, _ := json.Marshal(map[string]any{
			"prefix":    prefix,
			"cursor":    cursor,
			"page_size": ListPageSize,
		})
		answer := s.call(
			http.MethodPost,
			"/api/storage/v1/list",
			reqBody,
			map[string]string{"Content-Type": "application/json"},
			1<<20,
		)
		if answer.Status != http.StatusOK || len(answer.Body) > 1<<20 {
			if answer.Status != 0 {
				return nil, NewJobError("list_refused")
			}
			return nil, NewJobError("storage_unreachable")
		}
		if proven := answer.Headers["x-storage-proven-backup"]; proven != "" {
			s.ProvenBackup = proven
		}
		pageItems, nextCursor, err := parseListPage(answer.Body)
		if err != nil {
			return nil, err
		}
		found = append(found, pageItems...)
		if nextCursor == "" {
			return found, nil
		}
		cursor = nextCursor
	}
	return nil, NewJobError("list_too_long")
}

func parseListPage(raw []byte) ([]map[string]any, string, error) {
	var doc map[string]any
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	if err := dec.Decode(&doc); err != nil {
		return nil, "", NewJobError("list_invalid")
	}
	rawObjs, ok1 := doc["objects"].([]any)
	nextCursor, ok2 := doc["next_cursor"].(string)
	if !ok1 || !ok2 {
		return nil, "", NewJobError("list_invalid")
	}
	items := make([]map[string]any, 0, len(rawObjs))
	for _, entry := range rawObjs {
		m, ok := entry.(map[string]any)
		if !ok {
			return nil, "", NewJobError("list_invalid")
		}
		if _, ok := m["key"].(string); !ok {
			return nil, "", NewJobError("list_invalid")
		}
		items = append(items, m)
	}
	return items, nextCursor, nil
}

// Keys returns every object key under prefix across all pages.
func (s *StorageObjects) Keys(prefix string) ([]string, error) {
	items, err := s.listPages(prefix)
	if err != nil {
		return nil, err
	}
	keys := make([]string, len(items))
	for i, item := range items {
		keys[i] = item["key"].(string)
	}
	return keys, nil
}

// ListObjects returns every object's validated metadata (key, revision, size_bytes, content_hash) under prefix.
func (s *StorageObjects) ListObjects(prefix string) ([]ObjectMeta, error) {
	items, err := s.listPages(prefix)
	if err != nil {
		return nil, err
	}
	out := make([]ObjectMeta, 0, len(items))
	for _, item := range items {
		rev, ok1 := item["revision"].(string)
		hash, ok2 := item["content_hash"].(string)
		sizeNum, ok3 := item["size_bytes"].(json.Number)
		if !ok1 || !ok2 || !ok3 {
			return nil, NewJobError("list_invalid")
		}
		size, err := sizeNum.Int64()
		if err != nil || size < 0 {
			return nil, NewJobError("list_invalid")
		}
		out = append(out, ObjectMeta{
			Key:         item["key"].(string),
			Revision:    rev,
			SizeBytes:   size,
			ContentHash: hash,
		})
	}
	return out, nil
}

// Read fetches one object's bytes up to limit bytes (larger objects fail with object_too_large).
func (s *StorageObjects) Read(key string, limit int) ([]byte, error) {
	query := url.Values{"key": {key}}.Encode()
	answer := s.call(http.MethodGet, "/api/storage/v1/content?"+query, nil, nil, limit)
	if answer.Status != http.StatusOK {
		if answer.Status != 0 {
			return nil, NewJobError("read_refused")
		}
		return nil, NewJobError("storage_unreachable")
	}
	if len(answer.Body) > limit {
		return nil, NewJobError("object_too_large")
	}
	s.Reads++
	s.ReadBytes += int64(len(answer.Body))
	return answer.Body, nil
}
