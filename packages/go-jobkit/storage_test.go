package gojobkit_test

import (
	"net/http"
	"net/http/httptest"
	"testing"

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
type counted struct{ requests int }

func (c *counted) RoundTrip(request *http.Request) (*http.Response, error) {
	c.requests++
	return http.DefaultTransport.RoundTrip(request)
}

func TestARequestMayBringItsOwnRoundTripper(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	defer server.Close()
	own := new(counted)
	if answer := gojobkit.Send(gojobkit.RequestSpec{Method: "GET", URL: server.URL, RoundTripper: own}); answer.Status != http.StatusNoContent || own.requests != 1 {
		t.Errorf("%d requests, %+v", own.requests, answer)
	}
}
