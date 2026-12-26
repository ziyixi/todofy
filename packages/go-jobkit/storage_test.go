package gojobkit_test

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
)

func TestTheStorageKeyIsTheOneTheDeployDerives(t *testing.T) {
	// The shared cases come from storage/deploy/deploy-vars.mjs.
	for _, tc := range loadVectors(t).StorageKeys {
		key, err := gojobkit.StorageKey(tc.ReportKey, tc.Info)
		code := ""
		if err != nil {
			code = err.Error()
		}
		if key != tc.ExpectKey || code != tc.ExpectCode {
			t.Errorf("%+v: key %q, code %q", tc, key, code)
		}
	}
}

// counted sends as net/http does and counts.
type counted struct {
	requests int
	deadline bool
}

func (c *counted) RoundTrip(request *http.Request) (*http.Response, error) {
	c.requests++
	_, c.deadline = request.Context().Deadline()
	return http.DefaultTransport.RoundTrip(request)
}

func TestARequestMayBringItsOwnRoundTripper(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer server.Close()
	own := new(counted)
	if answer := gojobkit.Send(gojobkit.RequestSpec{Method: "GET", URL: server.URL, RoundTripper: own}); answer.Status != http.StatusNoContent || own.requests != 1 || !own.deadline {
		t.Errorf("%d requests, %+v", own.requests, answer)
	}
}

func TestStorageDoesNotCommitAfterPartFailureOrAcceptEmptyCleanup(t *testing.T) {
	fake := newFakeStorage([]int{401}, 2, "")
	store, err := gojobkit.NewStorageObjects(testOrigin, testKey, gojobkit.StorageOptions{Transport: fake.transport})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Put("b/part", []byte("part")); err != nil {
		t.Fatal(err)
	}
	if err := store.PutAlone("b/manifest", []byte("{}")); err == nil || err.Error() != "upload_refused" || store.Objects != 0 {
		t.Fatalf("manifest after failed part: %v, %d objects", err, store.Objects)
	}
	if _, err := store.SubmitCleanupManifest(gojobkit.CleanupManifest{ManifestID: "synthetic", Namespace: "copies"}); err == nil || err.Error() != "cleanup_invalid" || store.Objects != 0 {
		t.Fatalf("empty cleanup: %v, %d objects", err, store.Objects)
	}
}

func TestStorageBoundsTheWholeListingAndEachCall(t *testing.T) {
	pages := 0
	store, err := gojobkit.NewStorageObjects(testOrigin, testKey, gojobkit.StorageOptions{
		Deadline: time.Minute,
		Transport: func(spec gojobkit.RequestSpec) gojobkit.Response {
			if pages == 0 {
				if _, ok := spec.Context.Deadline(); !ok {
					t.Error("missing overall deadline")
				}
			}
			pages++
			return gojobkit.Response{Status: 200, Body: []byte(`{"objects":[],"next_cursor":"more"}`)}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Keys("b/"); err == nil || err.Error() != "list_too_long" || pages != gojobkit.MaxListPages {
		t.Fatalf("incomplete listing: err=%v pages=%d", err, pages)
	}
}

func TestStorageRejectsANonnumericListedSize(t *testing.T) {
	store, err := gojobkit.NewStorageObjects(testOrigin, testKey, gojobkit.StorageOptions{Transport: func(gojobkit.RequestSpec) gojobkit.Response {
		return gojobkit.Response{Status: 200, Body: []byte(`{"objects":[{"key":"b/a","revision":"r","content_hash":"abc","size_bytes":"0"}],"next_cursor":""}`)}
	}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.ListObjects("b/"); err == nil || err.Error() != "list_invalid" {
		t.Errorf("size read as a string: %v", err)
	}
}
