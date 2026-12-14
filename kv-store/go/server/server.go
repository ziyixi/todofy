package server

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"

	"github.com/ziyixi/todofy/kv-store/go/auth"
	"github.com/ziyixi/todofy/kv-store/go/engine"
	goaccess "github.com/ziyixi/todofy/packages/go-access"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	kvstorev1 "github.com/ziyixi/todofy/proto/kvstore/v1"
	"google.golang.org/protobuf/proto"
)

const MaxJSONBodyBytes = 8 * 1024 * 1024

// Options configures a kv-store HTTP ingress handler.
type Options struct {
	RequireAccess  bool
	AccessVerifier *goaccess.Verifier
	BlobFetcher    engine.BlobFetcher
	BuildInfoPath  string
}

type handler struct {
	engine        *engine.Engine
	policy        *auth.TokenPolicy
	requireAccess bool
	blobFetcher   engine.BlobFetcher
	buildInfoPath string
	sourceSHA     *string
	ingressKind   string

	verifierMu     sync.Mutex
	accessVerifier *goaccess.Verifier
}

// NewHandler constructs either the public (Access JWT + Bearer) or internal (Bearer only) HTTP handler.
func NewHandler(eng *engine.Engine, policy *auth.TokenPolicy, opts Options) http.Handler {
	var shaPtr *string
	if sha := auth.BakedSourceSHA(opts.BuildInfoPath); sha != "" {
		s := sha
		shaPtr = &s
	}
	ingress := "internal"
	if opts.RequireAccess {
		ingress = "public"
	}
	h := &handler{
		engine:         eng,
		policy:         policy,
		requireAccess:  opts.RequireAccess,
		blobFetcher:    opts.BlobFetcher,
		buildInfoPath:  opts.BuildInfoPath,
		sourceSHA:      shaPtr,
		ingressKind:    ingress,
		accessVerifier: opts.AccessVerifier,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", h.handleHealthz)
	mux.HandleFunc("POST /api/kv/v1/batch-get", h.handleBatchGet)
	mux.HandleFunc("POST /api/kv/v1/batch-put", h.handleBatchPut)
	mux.HandleFunc("POST /api/kv/v1/batch-delete", h.handleBatchDelete)
	mux.HandleFunc("POST /api/kv/v1/scan", h.handleScan)
	mux.HandleFunc("POST /api/kv/v1/blobs/stat", h.handleStatBlobs)
	mux.HandleFunc("POST /api/kv/v1/search", h.handleSearch)
	mux.HandleFunc("PUT /api/kv/v1/blobs/{sha256}", h.handlePutBlob)
	mux.HandleFunc("GET /api/kv/v1/blobs/{sha256}", h.handleGetBlob)
	return mux
}

func (h *handler) resolveVerifier() (*goaccess.Verifier, *engine.KvError) {
	h.verifierMu.Lock()
	defer h.verifierMu.Unlock()
	if h.accessVerifier != nil {
		return h.accessVerifier, nil
	}
	v, kvErr := auth.BakedAccessVerifier(h.buildInfoPath)
	if kvErr != nil {
		return nil, kvErr
	}
	h.accessVerifier = v
	return v, nil
}

func (h *handler) authorize(r *http.Request) (string, *engine.KvError) {
	// Public ingress MUST verify Cloudflare Access JWT BEFORE reading any request body byte.
	if h.requireAccess {
		assertions := r.Header.Values("Cf-Access-Jwt-Assertion")
		if len(assertions) != 1 || assertions[0] == "" {
			return "", engine.NewKvError("UNAUTHENTICATED", "KV_ACCESS_REQUIRED", "Access assertion required")
		}
		verifier, kvErr := h.resolveVerifier()
		if kvErr != nil {
			return "", kvErr
		}
		if err := verifier.Verify(assertions[0]); err != nil {
			if errors.Is(err, goaccess.ErrAccessKeysUnavailable) {
				return "", engine.NewKvError("UNAVAILABLE", "ACCESS_KEYS_UNAVAILABLE", "Access signing keys unavailable")
			}
			return "", engine.NewKvError("UNAUTHENTICATED", "KV_ACCESS_INVALID", "Access assertion invalid")
		}
	}
	return h.policy.AuthenticateBearer(r.Header.Get("Authorization"))
}

func readBoundedBody(r *http.Request, maxBytes int, contentType string) ([]byte, *engine.KvError) {
	ct := strings.ToLower(strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]))
	if ct != contentType {
		return nil, engine.NewKvError("INVALID_ARGUMENT", "KV_INVALID_CONTENT_TYPE", "Use "+contentType)
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, int64(maxBytes)+1))
	if err != nil {
		return nil, engine.NewKvError("INVALID_ARGUMENT", "KV_INVALID_REQUEST", "Invalid request body")
	}
	if len(raw) > maxBytes {
		return nil, engine.NewKvError("INVALID_ARGUMENT", "KV_BODY_TOO_LARGE", "Request body exceeds limit")
	}
	return raw, nil
}

func decodeProto(raw []byte, dst proto.Message) *engine.KvError {
	if _, err := wirejson.Unmarshal(raw, dst, wirejson.ReadOptions{Strict: true}); err != nil {
		return engine.NewKvError("INVALID_ARGUMENT", "KV_INVALID_REQUEST", "Invalid KV wire JSON request")
	}
	return nil
}

func writeWireJSON(w http.ResponseWriter, msg proto.Message) {
	raw, err := wirejson.Marshal(msg, wirejson.WriteOptions{})
	if err != nil {
		writeError(w, err)
		return
	}
	setPrivateHeaders(w.Header())
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func writeJSON(w http.ResponseWriter, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		writeError(w, err)
		return
	}
	setPrivateHeaders(w.Header())
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
}

func itemToProto(rec engine.EntryRecord) *kvstorev1.KvItem {
	valB64 := ""
	if rec.Value != nil {
		valB64 = base64.StdEncoding.EncodeToString(rec.Value)
	}
	return &kvstorev1.KvItem{
		Key:         rec.Key,
		ValueBase64: valB64,
		Sha256:      rec.SHA256,
		SizeBytes:   int32(rec.SizeBytes),
		IsBlob:      rec.IsBlob(),
		UpdatedMs:   float64(rec.UpdatedMs),
	}
}

func decodeStrictBase64(s string) ([]byte, *engine.KvError) {
	if strings.ContainsAny(s, "\r\n") {
		return nil, engine.NewKvError("INVALID_ARGUMENT", "KV_INVALID_BASE64", "Invalid base64 payload")
	}
	for i := 0; i < len(s); i++ {
		if s[i] > 127 {
			return nil, engine.NewKvError("INVALID_ARGUMENT", "KV_INVALID_BASE64", "Invalid base64 payload")
		}
	}
	decoded, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return nil, engine.NewKvError("INVALID_ARGUMENT", "KV_INVALID_BASE64", "Invalid base64 payload")
	}
	return decoded, nil
}

func (h *handler) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	dirty, flushed, err := h.engine.SeqPair()
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, map[string]any{
		"service":            "kv-store",
		"status":             "ok",
		"ingress":            h.ingressKind,
		"source_sha":         h.sourceSHA,
		"release_request_id": os.Getenv("KV_STORE_RELEASE_REQUEST_ID"),
		"dirty_seq":          dirty,
		"flushed_seq":        flushed,
	})
}

func (h *handler) handleBatchGet(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	raw, kvErr := readBoundedBody(r, MaxJSONBodyBytes, "application/json")
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	var req kvstorev1.BatchGetRequest
	if kvErr := decodeProto(raw, &req); kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	items, missing, err := h.engine.BatchGet(ns, req.GetKeys())
	if err != nil {
		writeError(w, err)
		return
	}
	pbItems := make([]*kvstorev1.KvItem, len(items))
	for i, rec := range items {
		pbItems[i] = itemToProto(rec)
	}
	writeWireJSON(w, &kvstorev1.BatchGetResponse{Items: pbItems, MissingKeys: missing})
}

func (h *handler) handleBatchPut(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	raw, kvErr := readBoundedBody(r, MaxJSONBodyBytes, "application/json")
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	var req kvstorev1.BatchPutRequest
	if kvErr := decodeProto(raw, &req); kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	specs := make([]engine.PutSpec, 0, len(req.GetEntries()))
	for _, entry := range req.GetEntries() {
		if entry.GetBlobSha256() != "" {
			specs = append(specs, engine.PutSpec{
				Key:        entry.GetKey(),
				BlobSHA256: entry.GetBlobSha256(),
				FTSText:    entry.GetFtsText(),
			})
			continue
		}
		decoded, decErr := decodeStrictBase64(entry.GetValueBase64())
		if decErr != nil {
			writeRPCError(w, decErr)
			return
		}
		specs = append(specs, engine.PutSpec{
			Key:     entry.GetKey(),
			Value:   decoded,
			FTSText: entry.GetFtsText(),
		})
	}
	written, dirtySeq, err := h.engine.BatchPut(ns, specs)
	if err != nil {
		writeError(w, err)
		return
	}
	writeWireJSON(w, &kvstorev1.BatchPutResponse{Written: int32(written), DirtySeq: float64(dirtySeq)})
}

func (h *handler) handleBatchDelete(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	raw, kvErr := readBoundedBody(r, MaxJSONBodyBytes, "application/json")
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	var req kvstorev1.BatchDeleteRequest
	if kvErr := decodeProto(raw, &req); kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	deleted, dirtySeq, err := h.engine.BatchDelete(ns, req.GetKeys())
	if err != nil {
		writeError(w, err)
		return
	}
	writeWireJSON(w, &kvstorev1.BatchDeleteResponse{Deleted: int32(deleted), DirtySeq: float64(dirtySeq)})
}

func (h *handler) handleScan(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	raw, kvErr := readBoundedBody(r, MaxJSONBodyBytes, "application/json")
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	var req kvstorev1.ScanRequest
	if kvErr := decodeProto(raw, &req); kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	items, nextCursor, err := h.engine.Scan(ns, engine.ScanOptions{
		Prefix:        req.GetPrefix(),
		Cursor:        req.GetCursor(),
		Limit:         int(req.GetLimit()),
		IncludeValues: req.GetIncludeValues(),
	})
	if err != nil {
		writeError(w, err)
		return
	}
	pbItems := make([]*kvstorev1.KvItem, len(items))
	for i, rec := range items {
		pbItems[i] = itemToProto(rec)
	}
	writeWireJSON(w, &kvstorev1.ScanResponse{Items: pbItems, NextCursor: nextCursor})
}

func (h *handler) handleStatBlobs(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	raw, kvErr := readBoundedBody(r, MaxJSONBodyBytes, "application/json")
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	var req kvstorev1.StatBlobsRequest
	if kvErr := decodeProto(raw, &req); kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	statuses, err := h.engine.StatBlobs(req.GetSha256S(), ns)
	if err != nil {
		writeError(w, err)
		return
	}
	pbStats := make([]*kvstorev1.BlobStat, len(statuses))
	for i, st := range statuses {
		pbStats[i] = &kvstorev1.BlobStat{
			Sha256:       st.SHA256,
			PresentLocal: st.PresentLocal,
			Known:        st.Known,
			SizeBytes:    int32(st.SizeBytes),
		}
	}
	writeWireJSON(w, &kvstorev1.StatBlobsResponse{Stats: pbStats})
}

func (h *handler) handleSearch(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	raw, kvErr := readBoundedBody(r, MaxJSONBodyBytes, "application/json")
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	var req kvstorev1.SearchTextRequest
	if kvErr := decodeProto(raw, &req); kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	results, err := h.engine.SearchText(ns, req.GetQuery(), req.GetPrefix(), int(req.GetLimit()))
	if err != nil {
		writeError(w, err)
		return
	}
	hits := make([]*kvstorev1.SearchHit, len(results))
	for i, hit := range results {
		hits[i] = &kvstorev1.SearchHit{Key: hit.Key, Snippet: hit.Snippet, Rank: hit.Rank}
	}
	writeWireJSON(w, &kvstorev1.SearchTextResponse{Hits: hits})
}

func (h *handler) handlePutBlob(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	sha := r.PathValue("sha256")
	if err := engine.ValidateSHA256(sha); err != nil {
		writeError(w, err)
		return
	}
	data, kvErr := readBoundedBody(r, engine.MaxBlobBytes, "application/octet-stream")
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	sizeBytes, err := h.engine.PutBlob(sha, data, ns, false)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, map[string]any{"sha256": sha, "size_bytes": sizeBytes})
}

func (h *handler) handleGetBlob(w http.ResponseWriter, r *http.Request) {
	ns, kvErr := h.authorize(r)
	if kvErr != nil {
		writeRPCError(w, kvErr)
		return
	}
	sha := r.PathValue("sha256")
	if err := engine.ValidateSHA256(sha); err != nil {
		writeError(w, err)
		return
	}
	data, err := h.engine.GetBlob(sha, ns, h.blobFetcher)
	if err != nil {
		writeError(w, err)
		return
	}
	if data == nil {
		writeRPCError(w, engine.NewKvError("NOT_FOUND", "KV_BLOB_NOT_FOUND", "Blob not found"))
		return
	}
	setPrivateHeaders(w.Header())
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Content-Sha256", sha)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}
