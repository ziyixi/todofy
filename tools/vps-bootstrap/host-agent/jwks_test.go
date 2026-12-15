package main

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// jwksFixtureFetcher is a KeyFetcher that answers every fetch with body, or err, and records the URLs it was asked
// for when urls is set.
type jwksFixtureFetcher struct {
	body []byte
	err  error
	urls *[]string
}

func (f jwksFixtureFetcher) Fetch(_ context.Context, url string, _ time.Duration) ([]byte, error) {
	if f.urls != nil {
		*f.urls = append(*f.urls, url)
	}
	if f.err != nil {
		return nil, f.err
	}
	return f.body, nil
}

// jwksCase is one row of fixtures/jwks-cases.json; its description says how each field builds the key set.
type jwksCase struct {
	Name string  `json:"name"`
	Kid  string  `json:"kid"`
	Body *string `json:"body"`
	Edit *struct {
		Set            map[string]any `json:"set"`
		Drop           []string       `json:"drop"`
		TruncateNBytes int            `json:"truncate_n_bytes"`
		AppendN        string         `json:"append_n"`
	} `json:"edit"`
	Append         []map[string]any `json:"append"`
	AppendDistinct int              `json:"append_distinct"`
	Repeat         int              `json:"repeat"`
	PadTo          int              `json:"pad_to"`
	Want           string           `json:"want"`
}

// buildKeySet is a case's key set body, built from test-only-jwks.json as the fixture's description says.
func buildKeySet(t testing.TB, tc jwksCase) []byte {
	t.Helper()
	if tc.Body != nil {
		return []byte(*tc.Body)
	}
	var set struct {
		Keys []map[string]any `json:"keys"`
	}
	fixtureJSON(t, "test-only-jwks.json", &set)
	first := set.Keys[0]
	if tc.Edit != nil {
		for key, value := range tc.Edit.Set {
			first[key] = value
		}
		for _, key := range tc.Edit.Drop {
			delete(first, key)
		}
		if tc.Edit.TruncateNBytes > 0 {
			modulus, err := base64.RawURLEncoding.DecodeString(first["n"].(string))
			if err != nil {
				t.Fatal(err)
			}
			first["n"] = base64.RawURLEncoding.EncodeToString(modulus[:tc.Edit.TruncateNBytes])
		}
		first["n"] = first["n"].(string) + tc.Edit.AppendN
	}
	keys := []map[string]any{first}
	for len(keys) < tc.Repeat {
		keys = append(keys, first)
	}
	keys = append(keys, tc.Append...)
	for index := range tc.AppendDistinct {
		copied := map[string]any{}
		for key, value := range first {
			copied[key] = value
		}
		copied["kid"] = fmt.Sprintf("extra-%d", index)
		keys = append(keys, copied)
	}
	body, err := json.Marshal(map[string]any{"keys": keys})
	if err != nil {
		t.Fatal(err)
	}
	if tc.PadTo > 0 {
		if len(body) > tc.PadTo {
			t.Fatalf("key set is already %d bytes", len(body))
		}
		body = append(body, bytes.Repeat([]byte(" "), tc.PadTo-len(body))...)
	}
	return body
}

// Every case of fixtures/jwks-cases.json through ParseJWKS and Lookup; every key returned is a usable one.
func TestKeySetCases(t *testing.T) {
	var file struct {
		Cases []jwksCase `json:"cases"`
	}
	fixtureJSON(t, "jwks-cases.json", &file)
	if len(file.Cases) == 0 {
		t.Fatal("no key set cases")
	}
	for _, tc := range file.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			keys, err := ParseJWKS(buildKeySet(t, tc))
			if err == nil {
				var key interface{ Size() int }
				key, err = keys.Lookup(tc.Kid)
				if err == nil && key.Size() != 256 {
					t.Fatalf("key of %d bytes", key.Size())
				}
			}
			if got := errorCode(err); got.Code != tc.Want {
				t.Fatalf("answer %+v, want %q", got, tc.Want)
			}
			for kid, key := range keys {
				if key.E != keyExponent || key.N.BitLen() < minKeyBits || key.N.BitLen() > maxKeyBits || kid == "" {
					t.Fatalf("unusable key %s returned", kid)
				}
			}
		})
	}
}

// jwksTestServer serves the test key set over TLS: /ok, /status (500), /redirect (to /ok), /exact (64 KiB),
// /oversize (64 KiB + 1) and /hang (answers nothing until the client gives up).
func jwksTestServer(t *testing.T, body []byte) *httptest.Server {
	t.Helper()
	release := make(chan struct{})
	mux := http.NewServeMux()
	mux.HandleFunc("/ok", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(body) })
	mux.HandleFunc("/status", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write(body)
	})
	mux.HandleFunc("/redirect", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/ok", http.StatusFound)
	})
	padded := func(size int) []byte { return append(bytes.Clone(body), bytes.Repeat([]byte(" "), size-len(body))...) }
	mux.HandleFunc("/exact", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(padded(MaxJWKSBytes)) })
	mux.HandleFunc("/oversize", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(padded(MaxJWKSBytes + 1))
	})
	mux.HandleFunc("/hang", func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	server := httptest.NewTLSServer(mux)
	t.Cleanup(server.Close)
	t.Cleanup(func() { close(release) })
	return server
}

// The host's fetcher over TLS: 200 gives the body (up to 64 KiB); a status other than 200, a redirect, a body over
// 64 KiB, a hang past the timeout, plain HTTP and a certificate the roots do not hold are INTENT_KEYS_UNAVAILABLE. It
// uses no proxy.
func TestHTTPKeyFetcher(t *testing.T) {
	body := fixtureBytes(t, "test-only-jwks.json")
	server := jwksTestServer(t, body)
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	fetcher := newHTTPKeyFetcher(roots)
	ctx := context.Background()
	got, err := fetcher.Fetch(ctx, server.URL+"/ok", 5*time.Second)
	if err != nil || !bytes.Equal(got, body) {
		t.Fatalf("200: %v", err)
	}
	if _, err := ParseJWKS(got); err != nil {
		t.Fatal(err)
	}
	if got, err := fetcher.Fetch(ctx, server.URL+"/exact", 5*time.Second); err != nil || len(got) != MaxJWKSBytes {
		t.Fatalf("64 KiB: %v", err)
	}
	unavailable := want{Code: CodeKeysUnavailable, Detail: DetailFetch}
	for _, path := range []string{"/status", "/redirect", "/oversize", "/missing"} {
		if _, err := fetcher.Fetch(ctx, server.URL+path, 5*time.Second); errorCode(err) != unavailable {
			t.Errorf("%s: %v", path, err)
		}
	}
	start := time.Now()
	if _, err := fetcher.Fetch(ctx, server.URL+"/hang", 200*time.Millisecond); errorCode(err) != unavailable {
		t.Errorf("hang: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Errorf("hang took %s", elapsed)
	}
	plain := "http://" + strings.TrimPrefix(server.URL, "https://") + "/ok"
	if _, err := fetcher.Fetch(ctx, plain, time.Second); errorCode(err) != unavailable {
		t.Errorf("plain HTTP: %v", err)
	}
	if _, err := fetcher.Fetch(ctx, server.URL+"/ok", 0); errorCode(err) != unavailable {
		t.Errorf("no timeout: %v", err)
	}
	if _, err := NewHTTPKeyFetcher().Fetch(ctx, server.URL+"/ok", 5*time.Second); errorCode(err) != unavailable {
		t.Errorf("untrusted certificate: %v", err)
	}
	transport, ok := fetcher.client.Transport.(*http.Transport)
	if !ok || transport.Proxy != nil || transport.TLSClientConfig.MinVersion < 0x0303 {
		t.Fatal("the transport must use no proxy and TLS 1.2 or later")
	}
}
