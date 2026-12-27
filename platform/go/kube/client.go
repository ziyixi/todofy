// Package kube reads the few Kubernetes objects the platform observes, with the Pod's own rotating identity. It never
// writes one.
package kube

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"

	gojobkit "github.com/ziyixi/todofy/packages/go-jobkit"
	goservice "github.com/ziyixi/todofy/packages/go-service"
	tracing "github.com/ziyixi/todofy/packages/go-tracing"
	"github.com/ziyixi/todofy/platform/go/declared"
)

const (
	serviceAccount = "/var/run/secrets/kubernetes.io/serviceaccount/"
	// maxAnswer holds 64 Pods with their managed fields several times over.
	maxAnswer = 8 << 20
)

var (
	// ErrMissing is an object the API server does not have.
	ErrMissing = errors.New("kubernetes object is missing")
	// ErrUnavailable is any other answer that is not the object. What the server said stays out of it.
	ErrUnavailable = errors.New("kubernetes is unavailable")

	namespacePattern = regexp.MustCompile(`\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z`)
	tokenPattern     = regexp.MustCompile(`\A[A-Za-z0-9_.-]{24,}\z`)
)

// Client reads objects of one namespace, and the few lists that span all of them.
type Client struct {
	api       *goservice.Dependency
	namespace string
}

// ValidNamespace reports whether a namespace may be put into a path.
func ValidNamespace(namespace string) bool { return namespacePattern.MatchString(namespace) }

// Open prepares a client; nothing is sent yet.
func Open(namespace string) (*Client, error) {
	if !ValidNamespace(namespace) {
		return nil, errors.New("invalid Kubernetes namespace")
	}
	tokenFile := variable("KUBERNETES_TOKEN_FILE", serviceAccount+"token")
	caFile := variable("KUBERNETES_CA_FILE", serviceAccount+"ca.crt")
	api, err := declared.Kubernetes.Open("", identity(tokenFile, caFile), tracing.Transport)
	if err != nil {
		return nil, err
	}
	if api == nil {
		return nil, errors.New(declared.Kubernetes.OriginVariable + " is not set")
	}
	return &Client{api: api, namespace: namespace}, nil
}

func variable(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

// identity trusts only the cluster's authority and sends the projected token, which the kubelet replaces while a
// process runs, so every call reads it again. Without an authority no certificate is trusted.
func identity(tokenFile, caFile string) goservice.Wrap {
	pool := x509.NewCertPool()
	if raw, err := os.ReadFile(caFile); err == nil {
		pool.AppendCertsFromPEM(raw)
	}
	cluster := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}
	return func(_ goservice.DependencySpec, next gojobkit.Transport) gojobkit.Transport {
		return func(spec gojobkit.RequestSpec) gojobkit.Response {
			raw, err := os.ReadFile(tokenFile)
			token := strings.TrimSpace(string(raw))
			if err != nil || !tokenPattern.MatchString(token) {
				return gojobkit.Response{}
			}
			spec.Headers["Authorization"] = "Bearer " + token
			spec.RoundTripper = cluster
			return next(spec)
		}
	}
}

// get reads one object or list.
func get[T any](ctx context.Context, c *Client, path string, query url.Values) (*T, error) {
	answer, err := c.api.Do(ctx, goservice.Request{
		Method:  http.MethodGet,
		Path:    path,
		Query:   query.Encode(),
		Headers: map[string]string{"Accept": "application/json"},
		Limit:   maxAnswer,
	})
	switch {
	case err != nil:
		return nil, ErrUnavailable
	case answer.Status == http.StatusNotFound:
		return nil, ErrMissing
	case answer.Status != http.StatusOK:
		return nil, ErrUnavailable
	}
	object := new(T)
	if json.Unmarshal(answer.Body, object) != nil {
		return nil, ErrUnavailable
	}
	return object, nil
}

func (c *Client) path(group, collection, name string) string {
	path := group + "/namespaces/" + c.namespace + "/" + collection
	if name != "" {
		path += "/" + url.PathEscape(name)
	}
	return path
}

// Deployment reads one Deployment.
func (c *Client) Deployment(ctx context.Context, name string) (*Deployment, error) {
	return get[Deployment](ctx, c, c.path("/apis/apps/v1", "deployments", name), nil)
}

// ConfigMap reads one ConfigMap.
func (c *Client) ConfigMap(ctx context.Context, name string) (*ConfigMap, error) {
	return get[ConfigMap](ctx, c, c.path("/api/v1", "configmaps", name), nil)
}

// PodsOf lists the Pods a Deployment of the namespace runs, found by its app label.
func (c *Client) PodsOf(ctx context.Context, deployment string) (*List[Pod], error) {
	return get[List[Pod]](ctx, c, c.path("/api/v1", "pods", ""), url.Values{
		"labelSelector": {"app=" + deployment},
		"limit":         {"20"},
	})
}

// Nodes lists the cluster's nodes; only the observer may.
func (c *Client) Nodes(ctx context.Context) (*List[Node], error) {
	return get[List[Node]](ctx, c, "/api/v1/nodes", url.Values{"limit": {"20"}})
}

// labelled selects what opted into monitoring, in every namespace. The limit is one Pod metrics and one inventory hold.
func labelled(more url.Values) url.Values {
	query := url.Values{"labelSelector": {WorkloadLabel}, "limit": {"64"}}
	for name, values := range more {
		query[name] = values
	}
	return query
}

// Deployments lists the labelled Deployments of every namespace.
func (c *Client) Deployments(ctx context.Context) (*List[Deployment], error) {
	return get[List[Deployment]](ctx, c, "/apis/apps/v1/deployments", labelled(nil))
}

// CronJobs lists the labelled CronJobs of every namespace.
func (c *Client) CronJobs(ctx context.Context) (*List[CronJob], error) {
	return get[List[CronJob]](ctx, c, "/apis/batch/v1/cronjobs", labelled(nil))
}

// Pods lists the labelled Pods of every namespace that a field selector takes ("status.phase=Failed").
func (c *Client) Pods(ctx context.Context, selector string) (*List[Pod], error) {
	return get[List[Pod]](ctx, c, "/api/v1/pods", labelled(url.Values{"fieldSelector": {selector}}))
}

// PodMetrics lists the labelled Pods' current use, from metrics-server.
func (c *Client) PodMetrics(ctx context.Context) (*List[PodMetrics], error) {
	return get[List[PodMetrics]](ctx, c, "/apis/metrics.k8s.io/v1beta1/pods", labelled(nil))
}

// Flux's own objects are read in its namespace only, where the observer may list them.
const (
	kustomizations = "/apis/kustomize.toolkit.fluxcd.io/v1/namespaces/flux-system/kustomizations"
	sources        = "/apis/source.toolkit.fluxcd.io/v1/namespaces/flux-system/"
)

// Kustomizations lists what Flux applies under a monitoring alias; ErrMissing is a cluster without Flux.
func (c *Client) Kustomizations(ctx context.Context) (*List[Kustomization], error) {
	return get[List[Kustomization]](ctx, c, kustomizations, labelled(nil))
}

// Sources lists the sources of one kind, "gitrepositories" or "ocirepositories"; ErrMissing is a cluster without it.
func (c *Client) Sources(ctx context.Context, collection string) (*List[Source], error) {
	return get[List[Source]](ctx, c, sources+collection, url.Values{"limit": {"64"}})
}

// Kustomization reads exactly one stage, under the runtime's named grants.
func (c *Client) Kustomization(ctx context.Context, name string) (*Kustomization, error) {
	if !ValidNamespace(name) {
		return nil, ErrMissing
	}
	return get[Kustomization](ctx, c, kustomizations+"/"+name, nil)
}

// OCIRepository reads one registry source in the controller namespace.
func (c *Client) OCIRepository(ctx context.Context, name string) (*Source, error) {
	if !ValidNamespace(name) {
		return nil, ErrMissing
	}
	return get[Source](ctx, c, sources+"ocirepositories/"+name, nil)
}

var releaseLock = regexp.MustCompile(`\b[A-Z][A-Z0-9_]*_RELEASE_LOCKED\b`)

// ReleaseLocked reports an explicit admission hold without forwarding a provider message.
func (c FluxCondition) ReleaseLocked() bool { return releaseLock.MatchString(c.Message) }
