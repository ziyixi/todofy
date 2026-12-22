// Package server is the dual-ingress HTTP API of the KV store: kvstore.v1's rpcs, generated from the proto, and the
// two binary routes of its content-addressed blobs.
package server

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"

	"github.com/ziyixi/todofy/kv-store/go/auth"
	"github.com/ziyixi/todofy/kv-store/go/engine"
	"github.com/ziyixi/todofy/kv-store/go/kvstoreapi"
	goaccess "github.com/ziyixi/todofy/packages/go-access"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	kvstorev1 "github.com/ziyixi/todofy/proto/kvstore/v1"
)

const MaxJSONBodyBytes = 8 * 1024 * 1024

// Options configures a kv-store HTTP ingress handler.
type Options struct {
	RequireAccess  bool
	AccessVerifier *goaccess.Verifier
	FetchBlob      FetchBlob
	BuildInfoPath  string
}

// FetchBlob reads a blob the local cache dropped, for as long as the request's context lasts.
type FetchBlob func(ctx context.Context, digest string) ([]byte, error)

// RemoteBlobs reads blobs from their second copy in Storage.
func RemoteBlobs(storage *goservice.Dependency) FetchBlob {
	return func(ctx context.Context, digest string) ([]byte, error) {
		answer, err := storage.Do(ctx, goservice.Request{
			Method: http.MethodGet,
			Path:   "/api/storage/v1/content",
			Query:  url.Values{"key": {"objects/" + digest}}.Encode(),
			Limit:  engine.MaxBlobBytes,
		})
		if err != nil {
			return nil, err
		}
		if answer.Status != http.StatusOK {
			return nil, goservice.NewError(goservice.Internal, "KV_REMOTE_BLOB_REFUSED", "Storage refused the blob")
		}
		return answer.Body, nil
	}
}

type handler struct {
	engine  *engine.Engine
	policy  *auth.TokenPolicy
	options Options

	verifierMu sync.Mutex
}

// NewHandler constructs either the public (Access JWT + Bearer) or internal (Bearer only) HTTP handler.
func NewHandler(eng *engine.Engine, policy *auth.TokenPolicy, opts Options) http.Handler {
	h := &handler{engine: eng, policy: policy, options: opts}
	mux := goservice.NewMux(goservice.Options{
		Name:         "KV",
		Domain:       "common.ziyixi.science",
		ReasonPrefix: "KV_",
		MaxBodyBytes: MaxJSONBodyBytes,
		Authorize:    h.authorize,
		MapError:     statusOf,
	})
	kvstoreapi.RegisterKvStore(mux, h)
	mux.Raw(goservice.RawRoute{
		Pattern:      "PUT /api/kv/v1/blobs/{sha256}",
		ContentType:  "application/octet-stream",
		MaxBodyBytes: engine.MaxBlobBytes,
		Check:        validDigest,
		Serve:        h.putBlob,
	})
	mux.Raw(goservice.RawRoute{Pattern: "GET /api/kv/v1/blobs/{sha256}", Check: validDigest, Serve: h.getBlob})
	mux.Health(h.health(auth.BakedSourceSHA(opts.BuildInfoPath)))
	return mux
}

// statusOf answers the engine's errors with their own code and reason.
func statusOf(err error) *goservice.Error {
	var known *engine.KvError
	if errors.As(err, &known) {
		return goservice.NewError(goservice.Code(known.Code), known.Reason, known.Message)
	}
	return nil
}

type namespaceKey struct{}

func namespaceOf(ctx context.Context) string {
	namespace, _ := ctx.Value(namespaceKey{}).(string)
	return namespace
}

func (h *handler) resolveVerifier() (*goaccess.Verifier, error) {
	h.verifierMu.Lock()
	defer h.verifierMu.Unlock()
	if h.options.AccessVerifier == nil {
		verifier, kvErr := auth.BakedAccessVerifier(h.options.BuildInfoPath)
		if kvErr != nil {
			return nil, kvErr
		}
		h.options.AccessVerifier = verifier
	}
	return h.options.AccessVerifier, nil
}

// authorize names the caller's namespace; the public ingress checks the Cloudflare Access assertion first.
func (h *handler) authorize(r *http.Request) (context.Context, error) {
	if h.options.RequireAccess {
		assertions := r.Header.Values("Cf-Access-Jwt-Assertion")
		if len(assertions) != 1 || assertions[0] == "" {
			return nil, engine.NewKvError("UNAUTHENTICATED", "KV_ACCESS_REQUIRED", "Access assertion required")
		}
		verifier, err := h.resolveVerifier()
		if err != nil {
			return nil, err
		}
		if err := verifier.Verify(assertions[0]); err != nil {
			if errors.Is(err, goaccess.ErrAccessKeysUnavailable) {
				return nil, engine.NewKvError("UNAVAILABLE", "ACCESS_KEYS_UNAVAILABLE", "Access signing keys unavailable")
			}
			return nil, engine.NewKvError("UNAUTHENTICATED", "KV_ACCESS_INVALID", "Access assertion invalid")
		}
	}
	namespace, kvErr := h.policy.AuthenticateBearer(r.Header.Get("Authorization"))
	if kvErr != nil {
		return nil, kvErr
	}
	return context.WithValue(r.Context(), namespaceKey{}, namespace), nil
}

func (h *handler) health(sourceSHA string) func() (map[string]any, error) {
	facts := map[string]any{"service": "kv-store", "status": "ok", "ingress": "internal", "source_sha": nil}
	if h.options.RequireAccess {
		facts["ingress"] = "public"
	}
	if sourceSHA != "" {
		facts["source_sha"] = sourceSHA
	}
	return func() (map[string]any, error) {
		dirty, flushed, err := h.engine.SeqPair()
		if err != nil {
			return nil, err
		}
		answer := map[string]any{
			"release_request_id": os.Getenv("KV_STORE_RELEASE_REQUEST_ID"),
			"dirty_seq":          dirty,
			"flushed_seq":        flushed,
		}
		for name, value := range facts {
			answer[name] = value
		}
		return answer, nil
	}
}

func itemsToProto(records []engine.EntryRecord) []*kvstorev1.KvItem {
	items := make([]*kvstorev1.KvItem, len(records))
	for i, record := range records {
		items[i] = &kvstorev1.KvItem{
			Key:         record.Key,
			ValueBase64: base64.StdEncoding.EncodeToString(record.Value),
			Sha256:      record.SHA256,
			SizeBytes:   int32(record.SizeBytes),
			IsBlob:      record.IsBlob(),
			UpdatedMs:   float64(record.UpdatedMs),
		}
	}
	return items
}

// decodeStrictBase64 refuses the line breaks base64.StdEncoding would skip.
func decodeStrictBase64(value string) ([]byte, error) {
	decoded, err := base64.StdEncoding.DecodeString(value)
	if err != nil || strings.ContainsAny(value, "\r\n") {
		return nil, engine.NewKvError("INVALID_ARGUMENT", "KV_INVALID_BASE64", "Invalid base64 payload")
	}
	return decoded, nil
}

func (h *handler) BatchGet(ctx context.Context, request *kvstorev1.BatchGetRequest) (*kvstorev1.BatchGetResponse, error) {
	items, missing, err := h.engine.BatchGet(namespaceOf(ctx), request.GetKeys())
	if err != nil {
		return nil, err
	}
	return &kvstorev1.BatchGetResponse{Items: itemsToProto(items), MissingKeys: missing}, nil
}

func (h *handler) BatchPut(ctx context.Context, request *kvstorev1.BatchPutRequest) (*kvstorev1.BatchPutResponse, error) {
	specs := make([]engine.PutSpec, len(request.GetEntries()))
	for i, entry := range request.GetEntries() {
		specs[i] = engine.PutSpec{Key: entry.GetKey(), BlobSHA256: entry.GetBlobSha256(), FTSText: entry.GetFtsText()}
		if entry.GetBlobSha256() != "" {
			continue
		}
		value, err := decodeStrictBase64(entry.GetValueBase64())
		if err != nil {
			return nil, err
		}
		specs[i].Value = value
	}
	written, dirtySeq, err := h.engine.BatchPut(namespaceOf(ctx), specs)
	if err != nil {
		return nil, err
	}
	return &kvstorev1.BatchPutResponse{Written: int32(written), DirtySeq: float64(dirtySeq)}, nil
}

func (h *handler) BatchDelete(ctx context.Context, request *kvstorev1.BatchDeleteRequest) (*kvstorev1.BatchDeleteResponse, error) {
	deleted, dirtySeq, err := h.engine.BatchDelete(namespaceOf(ctx), request.GetKeys())
	if err != nil {
		return nil, err
	}
	return &kvstorev1.BatchDeleteResponse{Deleted: int32(deleted), DirtySeq: float64(dirtySeq)}, nil
}

func (h *handler) Scan(ctx context.Context, request *kvstorev1.ScanRequest) (*kvstorev1.ScanResponse, error) {
	items, nextCursor, err := h.engine.Scan(namespaceOf(ctx), engine.ScanOptions{
		Prefix:        request.GetPrefix(),
		Cursor:        request.GetCursor(),
		Limit:         int(request.GetLimit()),
		IncludeValues: request.GetIncludeValues(),
	})
	if err != nil {
		return nil, err
	}
	return &kvstorev1.ScanResponse{Items: itemsToProto(items), NextCursor: nextCursor}, nil
}

func (h *handler) StatBlobs(ctx context.Context, request *kvstorev1.StatBlobsRequest) (*kvstorev1.StatBlobsResponse, error) {
	statuses, err := h.engine.StatBlobs(request.GetSha256S(), namespaceOf(ctx))
	if err != nil {
		return nil, err
	}
	stats := make([]*kvstorev1.BlobStat, len(statuses))
	for i, status := range statuses {
		stats[i] = &kvstorev1.BlobStat{
			Sha256:       status.SHA256,
			PresentLocal: status.PresentLocal,
			Known:        status.Known,
			SizeBytes:    int32(status.SizeBytes),
		}
	}
	return &kvstorev1.StatBlobsResponse{Stats: stats}, nil
}

func (h *handler) SearchText(ctx context.Context, request *kvstorev1.SearchTextRequest) (*kvstorev1.SearchTextResponse, error) {
	results, err := h.engine.SearchText(namespaceOf(ctx), request.GetQuery(), request.GetPrefix(), int(request.GetLimit()))
	if err != nil {
		return nil, err
	}
	hits := make([]*kvstorev1.SearchHit, len(results))
	for i, hit := range results {
		hits[i] = &kvstorev1.SearchHit{Key: hit.Key, Snippet: hit.Snippet, Rank: hit.Rank}
	}
	return &kvstorev1.SearchTextResponse{Hits: hits}, nil
}

func validDigest(r *http.Request) error { return engine.ValidateSHA256(r.PathValue("sha256")) }

func (h *handler) putBlob(ctx context.Context, r *http.Request, data []byte) (*goservice.Raw, error) {
	digest := r.PathValue("sha256")
	size, err := h.engine.PutBlob(digest, data, namespaceOf(ctx), false)
	if err != nil {
		return nil, err
	}
	return goservice.RawJSON(map[string]any{"sha256": digest, "size_bytes": size})
}

func (h *handler) getBlob(ctx context.Context, r *http.Request, _ []byte) (*goservice.Raw, error) {
	digest := r.PathValue("sha256")
	var fetcher engine.BlobFetcher
	if h.options.FetchBlob != nil {
		fetcher = func(digest string) ([]byte, error) { return h.options.FetchBlob(ctx, digest) }
	}
	data, err := h.engine.GetBlob(digest, namespaceOf(ctx), fetcher)
	if err != nil {
		return nil, err
	}
	if data == nil {
		return nil, engine.NewKvError("NOT_FOUND", "KV_BLOB_NOT_FOUND", "Blob not found")
	}
	return &goservice.Raw{Headers: map[string]string{"X-Content-Sha256": digest}, Body: data}, nil
}
