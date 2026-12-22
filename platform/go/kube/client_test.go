package kube_test

import (
	"context"
	"crypto/tls"
	"encoding/pem"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ziyixi/todofy/platform/go/fakes"
	"github.com/ziyixi/todofy/platform/go/kube"
)

func open(t *testing.T) *kube.Client {
	t.Helper()
	client, err := kube.Open("personal-cloud")
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestReadsObjectsAndLists(t *testing.T) {
	services := fakes.Serve(t, map[string]any{
		"kubernetes /apis/apps/v1/namespaces/personal-cloud/deployments/newsletter": `{"metadata":{"generation":3}}`,
		"kubernetes /api/v1/pods": `{"metadata":{"continue":"more"},"items":[{"status":{"phase":"Running"}}]}`,
	})
	client := open(t)
	deployment, err := client.Deployment(context.Background(), "newsletter")
	if err != nil || *deployment.Metadata.Generation != 3 {
		t.Errorf("deployment %+v, %v", deployment, err)
	}
	pods, err := client.Pods(context.Background(), "status.phase=Failed")
	if err != nil || len(pods.Items) != 1 || pods.Metadata.Continue != "more" {
		t.Errorf("pods %+v, %v", pods, err)
	}
	want := "kubernetes GET /api/v1/pods?fieldSelector=status.phase%3DFailed&labelSelector=fleet.ziyixi.science%2Fworkload&limit=64"
	if asked := services.Asked(); asked[len(asked)-1] != want {
		t.Errorf("asked %s", asked)
	}
}

func TestTellsAMissingObjectFromASilentServer(t *testing.T) {
	const path = "kubernetes /api/v1/namespaces/personal-cloud/configmaps/"
	fakes.Serve(t, map[string]any{path + "forbidden": 403, path + "nonsense": "{", path + "failing": 500})
	client := open(t)
	for name, want := range map[string]error{
		"absent": kube.ErrMissing, "forbidden": kube.ErrUnavailable, "nonsense": kube.ErrUnavailable, "failing": kube.ErrUnavailable,
	} {
		if _, err := client.ConfigMap(context.Background(), name); !errors.Is(err, want) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestReadsTheRotatedTokenAgain(t *testing.T) {
	services := fakes.Serve(t, map[string]any{"kubernetes /api/v1/nodes": `{"items":[]}`})
	client := open(t)
	file := os.Getenv("KUBERNETES_TOKEN_FILE")
	for token, sent := range map[string]bool{"too short": false, strings.Repeat("a\n", 20): false, fakes.Token: true} {
		if err := os.WriteFile(file, []byte(token), 0o600); err != nil {
			t.Fatal(err)
		}
		before := len(services.Asked())
		_, err := client.Nodes(context.Background())
		if (err == nil) != sent || (len(services.Asked()) > before) != sent {
			t.Errorf("token %q: %v", token, err)
		}
	}
}

func TestTrustsOnlyTheClustersAuthority(t *testing.T) {
	fakes.Serve(t, nil)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"items":[]}`))
	}))
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS12}
	server.StartTLS()
	defer server.Close()
	t.Setenv("KUBERNETES_API_ORIGIN", server.URL)
	authority := filepath.Join(t.TempDir(), "ca.crt")
	t.Setenv("KUBERNETES_CA_FILE", authority)
	if _, err := open(t).Nodes(context.Background()); !errors.Is(err, kube.ErrUnavailable) {
		t.Errorf("without the authority: %v", err)
	}
	raw := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(authority, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := open(t).Nodes(context.Background()); err != nil {
		t.Errorf("with the authority: %v", err)
	}
}

func TestNeedsAnAddressAndANamespace(t *testing.T) {
	t.Setenv("KUBERNETES_API_ORIGIN", "")
	if _, err := kube.Open("personal-cloud"); err == nil {
		t.Error("opened without an address")
	}
	fakes.Serve(t, nil)
	for _, namespace := range []string{"", "Upper", "a/b", "-a", strings.Repeat("a", 64)} {
		if _, err := kube.Open(namespace); err == nil {
			t.Errorf("took the namespace %q", namespace)
		}
	}
}
