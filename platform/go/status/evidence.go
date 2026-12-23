package status

import (
	"math"
	"regexp"
	"slices"
	"time"

	"github.com/ziyixi/todofy/platform/go/kube"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	runtime "github.com/ziyixi/todofy/proto/platform/runtime/v1"
	"google.golang.org/protobuf/types/known/timestamppb"
)

var (
	imagePattern = regexp.MustCompile(`\A[a-z0-9][a-z0-9._:/-]*@(sha256:[0-9a-f]{64})\z`)
	// The kubelet names a running image by the manifest it pulled. A registry mirror may differ, the digest cannot; a
	// bare containerd configuration ID proves no manifest.
	runningPattern = regexp.MustCompile(`\A(?:docker-pullable://)?[a-z0-9][a-z0-9._:/-]*@(sha256:[0-9a-f]{64})\z`)
	podReadiness   = []string{"True", "False", "Unknown"}
)

func digest(pattern *regexp.Regexp, image string) string {
	if match := pattern.FindStringSubmatch(image); match != nil {
		return match[1]
	}
	return ""
}

// objects are what Kubernetes has of one workload; nil is an object it does not have.
type objects struct {
	target     *kube.ConfigMap
	deployment *kube.Deployment
	pods       *kube.List[kube.Pod]
}

// physical is what runs, whatever a release says should.
type physical struct {
	process string
	// known is false when Kubernetes' answer was incomplete or not understood.
	known bool
	// ready is one Pod, fully rolled out, that runs exactly the image its Deployment names.
	ready                bool
	generation, observed *int32
	digest               string
}

func generation(value *int64) *int32 {
	if value == nil || *value < 1 || *value > math.MaxInt32 {
		return nil
	}
	number := int32(*value)
	return &number
}

// counted is whether every count is one. Kubernetes leaves out a status count that is 0.
func counted(values ...*int64) bool {
	return !slices.ContainsFunc(values, func(value *int64) bool {
		return value != nil && (*value < 0 || *value > math.MaxInt32)
	})
}

func (w workload) observe(deployment *kube.Deployment, pods *kube.List[kube.Pod]) physical {
	if deployment == nil {
		return physical{process: "missing", known: true}
	}
	if pods == nil {
		return physical{process: unknown}
	}
	status := deployment.Status
	seen := physical{
		process:    unknown,
		generation: generation(deployment.Metadata.Generation),
		observed:   generation(status.ObservedGeneration),
	}
	containers := deployment.Spec.Template.Spec.Containers
	if seen.generation == nil || seen.observed == nil || pods.Items == nil || pods.Metadata.Continue != "" ||
		len(containers) != 1 || containers[0].Name != w.Container || containers[0].Image == "" ||
		deployment.Spec.Replicas == nil ||
		!counted(deployment.Spec.Replicas, status.Replicas, status.ReadyReplicas, status.UpdatedReplicas, status.AvailableReplicas) {
		return seen
	}
	switch {
	case *deployment.Spec.Replicas == 0:
		seen.process, seen.known = "stopped", true
	case len(pods.Items) != 1:
		seen.process, seen.known = "starting", true
	default:
		w.observePod(&seen, deployment, &pods.Items[0])
	}
	return seen
}

func (w workload) observePod(seen *physical, deployment *kube.Deployment, pod *kube.Pod) {
	if cannotStart(pod) {
		seen.process, seen.known = "stopped", true
		return
	}
	if !w.understands(pod) {
		return
	}
	image := pod.Spec.Containers[0].Image
	seen.known = true
	seen.digest = digest(runningPattern, pod.Status.ContainerStatuses[0].ImageID)
	seen.ready = rolledOut(deployment) && *seen.observed >= *seen.generation && serves(pod) &&
		image == deployment.Spec.Template.Spec.Containers[0].Image &&
		seen.digest != "" && seen.digest == digest(imagePattern, image)
	switch {
	case seen.ready:
		seen.process = "running"
	case pod.Status.Phase == "Succeeded" || pod.Status.Phase == "Failed" || endsAgain(pod):
		seen.process = "stopped"
	default:
		seen.process = "starting"
	}
}

// understands is whether Kubernetes' answer describes the workload's one container and says once if the Pod is ready.
func (w workload) understands(pod *kube.Pod) bool {
	containers, states, ready := pod.Spec.Containers, pod.Status.ContainerStatuses, readiness(pod)
	return len(containers) == 1 && containers[0].Name == w.Container && containers[0].Image != "" &&
		len(states) == 1 && states[0].Name == w.Container && states[0].ImageID != "" &&
		len(ready) == 1 && slices.Contains(podReadiness, ready[0]) && pod.Status.Phase != ""
}

func readiness(pod *kube.Pod) []string {
	var found []string
	for _, condition := range pod.Status.Conditions {
		if condition.Type == "Ready" {
			found = append(found, condition.Status)
		}
	}
	return found
}

func serves(pod *kube.Pod) bool {
	state := pod.Status.ContainerStatuses[0]
	return pod.Metadata.DeletionTimestamp == nil && pod.Status.Phase == "Running" && readiness(pod)[0] == "True" &&
		state.Ready && state.State.Running != nil
}

// endsAgain is whether the Pod's program has ended more than once and does not run now, which is not a slow start.
func endsAgain(pod *kube.Pod) bool {
	state := pod.Status.ContainerStatuses[0]
	return pod.Metadata.DeletionTimestamp == nil && state.RestartCount > 0 && state.State.Running == nil
}

// cannotStart is whether what comes before the Pod's program fails: an image cannot be pulled, or an init container ended
// more than once and has not completed since. Kubernetes then names no running image.
func cannotStart(pod *kube.Pod) bool {
	noImage := func(container kube.ContainerStatus) bool {
		waiting := container.State.Waiting
		return waiting != nil && (waiting.Reason == "ErrImagePull" || waiting.Reason == "ImagePullBackOff")
	}
	unprepared := func(container kube.ContainerStatus) bool {
		ended := container.State.Terminated
		return noImage(container) ||
			container.RestartCount > 0 && (container.State.Waiting != nil || ended != nil && ended.ExitCode != 0)
	}
	return pod.Metadata.DeletionTimestamp == nil &&
		(slices.ContainsFunc(pod.Status.InitContainerStatuses, unprepared) || slices.ContainsFunc(pod.Status.ContainerStatuses, noImage))
}

func rolledOut(deployment *kube.Deployment) bool {
	status := deployment.Status
	one := func(count *int64) bool { return count != nil && *count == 1 }
	return deployment.Metadata.DeletionTimestamp == nil && one(deployment.Spec.Replicas) && one(status.Replicas) &&
		one(status.ReadyReplicas) && one(status.UpdatedReplicas) && one(status.AvailableReplicas)
}

const activated = "activated"

// wanted is the release the ConfigMap names and how far its installation is; nil and "" where it says neither.
func (w workload) wanted(target *kube.ConfigMap, generation *int32) (release *runtime.ReleaseTarget, phase string) {
	if target == nil {
		return nil, ""
	}
	if slices.Contains([]string{"target", "applying", activated}, target.Data["phase"]) {
		phase = target.Data["phase"]
	}
	release = &runtime.ReleaseTarget{
		WorkloadKey: w.Key,
		SourceSha:   target.Data["source_sha"],
		ImageDigest: digest(imagePattern, target.Data["image"]),
		RequestId:   target.Data["request_id"],
		Generation:  generation,
	}
	if _, err := wirejson.Marshal(release, wirejson.WriteOptions{}); err != nil {
		return nil, ""
	}
	return release, phase
}

// judge compares what runs with what was released. The running release counts only where the application itself says
// what it was built from: a Deployment's annotations and a ConfigMap are claims.
func (w workload) judge(seen objects, said business, at time.Time) *runtime.WorkloadStatus {
	running := w.observe(seen.deployment, seen.pods)
	wanted, phase := w.wanted(seen.target, running.generation)
	release := &runtime.ReleaseStatus{State: unknown, Desired: wanted, ObservedGeneration: running.observed}
	if running.ready && said.sourceSHA != "" && said.requestID != "" {
		release.Actual = &runtime.ReleaseTarget{
			WorkloadKey: w.Key,
			SourceSha:   said.sourceSHA,
			ImageDigest: running.digest,
			RequestId:   said.requestID,
			Generation:  running.observed,
		}
	}
	switch {
	case running.known && phase == activated:
		release.State = compare(release, running.ready, said)
	case running.known && phase != "":
		release.State = "pending"
	case seen.deployment == nil || seen.target == nil:
		release.State = "missing"
	}
	return w.report(running.process, said, release, at)
}

// compare is the state of a release whose installation finished.
func compare(release *runtime.ReleaseStatus, ready bool, said business) string {
	wanted, actual := release.GetDesired(), release.GetActual()
	switch {
	case actual == nil && ready:
		return unknown
	case actual == nil || !said.healthy || actual.GetSourceSha() != wanted.GetSourceSha() ||
		actual.GetImageDigest() != wanted.GetImageDigest() || actual.GetRequestId() != wanted.GetRequestId():
		return "degraded"
	case said.admission == "draining" || said.admission == "frozen":
		return "paused"
	default:
		return "ready"
	}
}

// unreadable is a workload whose objects could not be read.
func (w workload) unreadable(at time.Time) *runtime.WorkloadStatus {
	return w.report(unknown, business{admission: unknown, health: unknown}, &runtime.ReleaseStatus{State: unknown}, at)
}

func (w workload) report(process string, said business, release *runtime.ReleaseStatus, at time.Time) *runtime.WorkloadStatus {
	when := timestamppb.New(at.Truncate(time.Second))
	release.ObservedAt = when
	return &runtime.WorkloadStatus{
		Name:           "workloads/" + w.Key,
		WorkloadKey:    w.Key,
		ProcessState:   process,
		AdmissionState: said.admission,
		HealthState:    said.health,
		Release:        release,
		ObservedAt:     when,
		ActiveCount:    said.active,
		UnknownCount:   said.unknown,
	}
}
