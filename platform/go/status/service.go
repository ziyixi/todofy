// Package status answers platform.runtime.v1: what the configured workloads run, from Kubernetes and from the
// applications themselves. It changes nothing.
package status

import (
	"context"
	"encoding/base64"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	"github.com/ziyixi/todofy/platform/go/kube"
	"github.com/ziyixi/todofy/platform/go/runtimeapi"
	runtime "github.com/ziyixi/todofy/proto/platform/runtime/v1"
)

const (
	// Domain is the ErrorInfo domain of the daemon's APIs.
	Domain = "platform.ziyixi.science"

	freshness = 30 * time.Second
	maxPage   = 16
)

// Service holds one observation for a while, so that many readers cost the cluster one.
type Service struct {
	reader *reader
	// opsChannel is "invalid" when the operations settings were refused (NodeStatus.ops_channel).
	opsChannel *string

	lock  sync.Mutex
	value *runtime.NodeStatus
	read  time.Time
}

// Open reads the daemon's configuration.
func Open() (*Service, error) {
	path := os.Getenv("PLATFORM_RUNTIME_CONFIG")
	if path == "" {
		path = "/etc/personal-cloud/runtime.json"
	}
	config, err := readConfig(path)
	if err != nil {
		return nil, err
	}
	cluster, err := kube.Open(config.Namespace)
	if err != nil {
		return nil, err
	}
	applications, err := openApplications(config.Workloads)
	if err != nil {
		return nil, err
	}
	return &Service{reader: &reader{config: config, cluster: cluster, applications: applications, now: time.Now}}, nil
}

// OpsChannelInvalid makes the node's status say that the operations channel is off because its settings were refused.
func (s *Service) OpsChannelInvalid() {
	invalid := "invalid"
	s.opsChannel = &invalid
}

// Mux serves the runtime API. Only the cluster network and Cloudflare Access reach it.
func (s *Service) Mux() *goservice.Mux {
	mux := goservice.NewMux(goservice.Options{
		Name:       "runtime",
		Domain:     Domain,
		BadRequest: "BAD_REQUEST",
		Authorize:  func(r *http.Request) (context.Context, error) { return r.Context(), nil },
	})
	runtimeapi.RegisterRuntime(mux, s)
	mux.Health("platform-runtime", func() (map[string]any, error) {
		return map[string]any{"release_request_id": os.Getenv(requestVariable)}, nil
	})
	return mux
}

// observed outlives the request that started it: others wait for the same observation.
func (s *Service) observed(ctx context.Context) *runtime.NodeStatus {
	s.lock.Lock()
	defer s.lock.Unlock()
	if s.value == nil || time.Since(s.read) >= freshness {
		s.value = s.reader.collect(context.WithoutCancel(ctx))
		s.value.OpsChannel = s.opsChannel
		s.read = time.Now()
	}
	return s.value
}

// GetNodeStatus is the rpc.
func (s *Service) GetNodeStatus(ctx context.Context, _ *runtime.GetNodeStatusRequest) (*runtime.NodeStatus, error) {
	return s.observed(ctx), nil
}

// GetWorkload is the rpc. A name that is not configured starts no observation.
func (s *Service) GetWorkload(ctx context.Context, request *runtime.GetWorkloadRequest) (*runtime.WorkloadStatus, error) {
	place := slices.IndexFunc(s.reader.config.Workloads, func(item workload) bool {
		return request.GetName() == "workloads/"+item.Key
	})
	if place < 0 {
		return nil, goservice.NewError(goservice.NotFound, "WORKLOAD_NOT_FOUND", "The configured workload was not found.")
	}
	return s.observed(ctx).GetWorkloads()[place], nil
}

// ListWorkloads is the rpc.
func (s *Service) ListWorkloads(ctx context.Context, request *runtime.ListWorkloadsRequest) (*runtime.ListWorkloadsResponse, error) {
	total := len(s.reader.config.Workloads)
	start, ok := readToken(request.GetPageToken())
	if !ok || start >= total {
		return nil, goservice.NewError(goservice.InvalidArgument, "BAD_REQUEST", "The page token is invalid.")
	}
	size := int(request.GetPageSize())
	if size == 0 {
		size = maxPage
	}
	end := min(start+size, total)
	page := &runtime.ListWorkloadsResponse{Workloads: s.observed(ctx).GetWorkloads()[start:end]}
	if end < total {
		page.NextPageToken = pageToken(end)
	}
	return page, nil
}

const tokenVersion = "v1:"

func pageToken(start int) string {
	return base64.RawURLEncoding.EncodeToString([]byte(tokenVersion + strconv.Itoa(start)))
}

func readToken(token string) (start int, ok bool) {
	if token == "" {
		return 0, true
	}
	raw, _ := base64.RawURLEncoding.DecodeString(token)
	start, err := strconv.Atoi(strings.TrimPrefix(string(raw), tokenVersion))
	return start, err == nil && start > 0 && pageToken(start) == token
}
