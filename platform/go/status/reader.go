package status

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"time"

	"github.com/ziyixi/todofy/platform/go/kube"
	runtime "github.com/ziyixi/todofy/proto/platform/runtime/v1"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// budget is for every workload together, so that many slow answers cannot add up.
const budget = 12 * time.Second

type reader struct {
	config       *config
	cluster      *kube.Client
	applications applications
	now          func() time.Time
}

// optional is an object, nil when the cluster does not have it.
func optional[T any](object *T, err error) (*T, error) {
	if errors.Is(err, kube.ErrMissing) {
		return nil, nil
	}
	return object, err
}

// observe reports one workload, and whether its objects could be read.
func (r *reader) observe(ctx context.Context, item workload) (*runtime.WorkloadStatus, bool) {
	var (
		seen objects
		err  error
	)
	target := func() (*kube.ConfigMap, error) { return optional(r.cluster.ConfigMap(ctx, item.ReleaseConfigMap)) }
	if seen.target, err = target(); err != nil {
		return item.unreadable(r.now()), false
	}
	if seen.deployment, err = optional(r.cluster.Deployment(ctx, item.Deployment)); err != nil {
		return item.unreadable(r.now()), false
	}
	if seen.pods, err = optional(r.cluster.PodsOf(ctx, item.Deployment)); err != nil {
		return item.unreadable(r.now()), false
	}
	said := r.applications.read(ctx, item)
	// A release that changed meanwhile must not be compared with the Pod of the one before.
	if again, err := target(); err != nil || !reflect.DeepEqual(again, seen.target) {
		return item.unreadable(r.now()), false
	}
	return item.judge(seen, said, r.now()), true
}

func (r *reader) collect(ctx context.Context) *runtime.NodeStatus {
	ctx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	node := &runtime.NodeStatus{Name: "nodeStatus", NodeKey: r.config.NodeKey}
	readable := false
	for _, item := range r.config.Workloads {
		status, ok := r.observe(ctx, item)
		node.Workloads = append(node.Workloads, status)
		readable = readable || ok
	}
	node.State = nodeState(node.GetWorkloads())
	if !readable {
		node.State = "unavailable"
	}
	node.ObservedAt = timestamppb.New(r.now().Truncate(time.Second))
	return node
}

func nodeState(workloads []*runtime.WorkloadStatus) string {
	present := func(status *runtime.WorkloadStatus) bool { return status.GetProcessState() != "missing" }
	unclear := func(status *runtime.WorkloadStatus) bool { return status.GetRelease().GetState() == unknown }
	impaired := func(status *runtime.WorkloadStatus) bool {
		return status.GetRelease().GetState() != "ready" ||
			(status.GetHealthState() != "healthy" && status.GetHealthState() != unsupported)
	}
	switch {
	case !slices.ContainsFunc(workloads, present):
		return "missing"
	case slices.ContainsFunc(workloads, unclear):
		return unknown
	case slices.ContainsFunc(workloads, impaired):
		return "degraded"
	default:
		return "ready"
	}
}
