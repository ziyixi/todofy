package observer

import (
	"context"
	"math"
	"regexp"
	"slices"
	"time"

	"github.com/ziyixi/todofy/platform/go/kube"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// The rows of one report (contracts/fleet-report-v1) and the label that names an object's app: its app.toml id, which
// tools/service-catalog/completeness.py checks in every manifest.
const (
	maxDeployments = 16
	maxJobs        = 32
	partOfLabel    = "app.kubernetes.io/part-of"
)

const (
	ready       = "ready"
	starting    = "starting"
	stopped     = "stopped"
	degraded    = "degraded"
	unknown     = "unknown"
	observed    = "observed"
	unavailable = "unavailable"
	truncated   = "truncated"
)

// timePattern is Kubernetes' form of a time. Two of them compare as text.
var timePattern = regexp.MustCompile(`\A[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z\z`)

// workloads are the labelled objects of the cluster. A nil list could not be read.
type workloads struct {
	deployments *kube.List[kube.Deployment]
	pods        *kube.List[kube.Pod]
	cronJobs    *kube.List[kube.CronJob]
	failed      *kube.List[kube.Pod]
	succeeded   *kube.List[kube.Pod]
}

// readWorkloads makes five list reads. Without Deployments and current Pods nothing is known; CronJobs fail alone, and
// finished Pods only refine what is said of CronJobs.
func readWorkloads(ctx context.Context, cluster *kube.Client) workloads {
	if cluster == nil {
		return workloads{}
	}
	var read workloads
	var err error
	if read.deployments, err = cluster.Deployments(ctx); err != nil {
		return workloads{}
	}
	if read.pods, err = cluster.Pods(ctx, "status.phase!=Succeeded,status.phase!=Failed"); err != nil {
		return workloads{}
	}
	read.cronJobs, _ = cluster.CronJobs(ctx)
	read.failed, _ = cluster.Pods(ctx, "status.phase=Failed")
	read.succeeded, _ = cluster.Pods(ctx, "status.phase=Succeeded")
	return read
}

// incomplete is an inventory that names no workload; state says why.
func incomplete(state string) *telemetry.WorkloadInventory {
	return &telemetry.WorkloadInventory{State: state}
}

// place is where an alias is declared.
type place struct{ namespace, key string }

// inventory reports every labelled Deployment and CronJob under its alias, with counts and states only. It also returns
// the Pods it counted, for their use, and the CronJob recoveries to remember.
func (w workloads) inventory(remembered map[string]string) (*telemetry.WorkloadInventory, []kube.Pod, map[string]string) {
	if w.deployments == nil || w.deployments.Items == nil || w.pods == nil || w.pods.Items == nil ||
		(w.cronJobs != nil && w.cronJobs.Items == nil) {
		return incomplete(unavailable), nil, nil
	}
	pods := currentPods(w.pods.Items)
	// A partial list can establish neither unique aliases nor whole counts.
	if partial(w.deployments, len(w.deployments.Items)) || partial(w.pods, len(pods)) {
		return incomplete(truncated), nil, nil
	}
	selected := aliases(pods)
	if selected == nil {
		return incomplete(unavailable), nil, nil
	}
	schedules, complete := []kube.CronJob(nil), false
	if w.cronJobs != nil {
		schedules = w.cronJobs.Items[:min(len(w.cronJobs.Items), maxObjects)]
		complete = !partial(w.cronJobs, len(w.cronJobs.Items))
	}
	if !declareOnce(w.deployments.Items, schedules, pods) {
		return incomplete(unavailable), nil, nil
	}
	own := map[string][]kube.Pod{}
	for _, pod := range pods {
		key := selected[nameOf(pod.Metadata)]
		own[key] = append(own[key], pod)
	}
	result := &telemetry.WorkloadInventory{State: observed}
	for _, deployment := range w.deployments.Items {
		key := workloadKey(deployment.Metadata)
		result.Workloads = append(result.Workloads, label(deploymentRow(deployment, own[key], key), deployment.Metadata, own[key]))
	}
	runs, recovered := finishedRuns(w.failed, w.succeeded), map[string]string{}
	for _, schedule := range schedules {
		key := workloadKey(schedule.Metadata)
		row, recovery := runs.row(schedule, key, remembered[key])
		if recovery != "" {
			recovered[key] = recovery
		}
		// A CronJob's Pods carry its alias too, so a run waiting for its image shows here.
		result.Jobs = append(result.Jobs, label(row, schedule.Metadata, own[key]))
	}
	if !complete || len(result.Workloads) > maxDeployments || len(result.Jobs) > maxJobs {
		result.State = truncated
	}
	result.Workloads, result.Jobs = sorted(result.Workloads, maxDeployments), sorted(result.Jobs, maxJobs)
	return result, pods, recovered
}

func partial[T any](list *kube.List[T], count int) bool {
	return count > maxObjects || list.Metadata.Continue != ""
}

func sorted(rows []*telemetry.WorkloadObservation, most int) []*telemetry.WorkloadObservation {
	slices.SortFunc(rows, func(a, b *telemetry.WorkloadObservation) int {
		if a.GetWorkloadKey() < b.GetWorkloadKey() {
			return -1
		}
		return 1
	})
	return rows[:min(len(rows), most)]
}

// declareOnce reports whether every object has an alias of its own, in one namespace with its Pods.
func declareOnce(deployments []kube.Deployment, schedules []kube.CronJob, pods []kube.Pod) bool {
	namespaces := map[string]string{}
	for _, pod := range pods {
		namespaces[workloadKey(pod.Metadata)] = pod.Metadata.Namespace
	}
	declared := map[string]bool{}
	declare := func(meta kube.Meta) bool {
		key := workloadKey(meta)
		namespace, seen := namespaces[key]
		if key == "" || meta.Namespace == "" || declared[key] || (seen && namespace != meta.Namespace) {
			return false
		}
		declared[key] = true
		return true
	}
	return !slices.ContainsFunc(deployments, func(d kube.Deployment) bool { return !declare(d.Metadata) }) &&
		!slices.ContainsFunc(schedules, func(c kube.CronJob) bool { return !declare(c.Metadata) })
}

// label adds the app and a failed image pull to a row.
func label(row *telemetry.WorkloadObservation, meta kube.Meta, pods []kube.Pod) *telemetry.WorkloadObservation {
	if app := meta.Labels[partOfLabel]; keyPattern.MatchString(app) {
		row.App = &app
	}
	if failed := true; slices.ContainsFunc(pods, waitsForImage) {
		row.ImagePullFailed = &failed
	}
	return row
}

// waitsForImage reports whether the registry refused or failed a container's image; the kubelet keeps trying.
func waitsForImage(pod kube.Pod) bool {
	return slices.ContainsFunc(append(slices.Clone(pod.Status.InitContainerStatuses), pod.Status.ContainerStatuses...),
		func(status kube.ContainerStatus) bool {
			waiting := status.State.Waiting
			return waiting != nil && (waiting.Reason == "ErrImagePull" || waiting.Reason == "ImagePullBackOff")
		})
}

// counted is a whole number a report may carry; without one it is fallback.
func counted(value *int64, fallback int32) (int32, bool) {
	if value == nil {
		return fallback, true
	}
	return int32(min(max(*value, 0), math.MaxInt32)), *value >= 0 && *value <= math.MaxInt32
}

// deploymentRow says how a Deployment does, from its own counts and its Pods'.
func deploymentRow(deployment kube.Deployment, pods []kube.Pod, key string) *telemetry.WorkloadObservation {
	row := &telemetry.WorkloadObservation{WorkloadKey: key, State: unknown}
	containers := deployment.Spec.Template.Spec.Containers
	if len(containers) < 1 || len(containers) > maxContainers {
		return row
	}
	row.ReadinessProbe = !slices.ContainsFunc(containers, func(c kube.Container) bool { return c.ReadinessProbe == nil })
	desired, desiredRead := counted(deployment.Spec.Replicas, 1)
	reported, reportedRead := counted(deployment.Status.ReadyReplicas, 0)
	if !desiredRead || !reportedRead {
		return row
	}
	row.DesiredCount = &desired
	states, restarts, ok := podStates(pods)
	if !ok {
		return row
	}
	readyPods := int32(states[ready])
	row.ReadyCount, row.RestartCount = &readyPods, &restarts
	generation, generationRead := counted(deployment.Metadata.Generation, 0)
	seen, seenRead := counted(deployment.Status.ObservedGeneration, -1)
	if !generationRead || !seenRead || generation == 0 || seen < 0 || seen > generation {
		return row
	}
	row.State = deploymentState(rollout{
		failed:  slices.ContainsFunc(deployment.Status.Conditions, rolloutFailed),
		behind:  seen < generation,
		desired: desired,
		enough:  reported >= desired && readyPods >= desired,
	}, states)
	return row
}

func rolloutFailed(condition kube.Condition) bool {
	return condition == kube.Condition{Type: "Progressing", Status: "False"} ||
		condition == kube.Condition{Type: "ReplicaFailure", Status: "True"}
}

// rollout is what a Deployment says of itself.
type rollout struct {
	failed, behind, enough bool
	desired                int32
}

func deploymentState(rollout rollout, pods map[string]int) string {
	switch {
	case rollout.desired > 0 && rollout.failed:
		return degraded
	case rollout.behind:
		return starting
	case rollout.desired == 0:
		return stopped
	case pods[unknown] > 0:
		return unknown
	case pods[degraded] > 0:
		return degraded
	case len(pods) == 0 || pods[starting] > 0:
		return starting
	case rollout.enough:
		return ready
	}
	return degraded
}

// podStates counts Pods by state and sums their restarts; ok is false when a count cannot be reported.
func podStates(pods []kube.Pod) (states map[string]int, restarts int32, ok bool) {
	states = map[string]int{}
	total := int64(0)
	for _, pod := range pods {
		for _, status := range append(slices.Clone(pod.Status.InitContainerStatuses), pod.Status.ContainerStatuses...) {
			if status.RestartCount < 0 {
				return nil, 0, false
			}
			total += min(status.RestartCount, math.MaxInt32+1)
		}
		states[podState(pod)]++
	}
	return states, int32(min(total, math.MaxInt32)), total <= math.MaxInt32
}

func podState(pod kube.Pod) string {
	switch {
	case pod.Status.Phase == "Pending":
		return starting
	case pod.Status.Phase != "Running" || len(pod.Status.ContainerStatuses) == 0:
		return unknown
	case slices.Contains(pod.Status.Conditions, kube.Condition{Type: "Ready", Status: "True"}) &&
		!slices.ContainsFunc(pod.Status.ContainerStatuses, func(c kube.ContainerStatus) bool { return !c.Ready }):
		return ready
	}
	return degraded
}

func at(text string) *timestamppb.Timestamp {
	when, err := time.Parse(time.RFC3339, text)
	if err != nil || !timePattern.MatchString(text) {
		return nil
	}
	return timestamppb.New(when)
}
