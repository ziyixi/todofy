package observer

import (
	"math"
	"slices"

	"github.com/ziyixi/todofy/platform/go/kube"
	jobsv1 "github.com/ziyixi/todofy/proto/common/jobs/v1"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
	"github.com/ziyixi/todofy/proto/go/wirejson"
)

// runs are the finished Pods of CronJobs, by the workload they belong to. Times are text in timePattern's form.
type runs struct {
	failed    map[place][]kube.Pod
	succeeded map[place]string
	records   map[place]record
}

// record is what the newest look at a declared job left of it (packages/go-jobkit/durable).
type record struct {
	at  string
	job *jobsv1.Job
}

func finishedRuns(failed, succeeded *kube.List[kube.Pod]) runs {
	found := runs{failed: map[place][]kube.Pod{}, succeeded: map[place]string{}, records: map[place]record{}}
	for _, pod := range finished(failed) {
		of := placeOf(pod.Metadata)
		found.failed[of] = append(found.failed[of], pod)
		found.keep(of, pod)
	}
	for _, pod := range finished(succeeded) {
		of := placeOf(pod.Metadata)
		found.succeeded[of] = max(found.succeeded[of], succeededAt(pod))
		found.keep(of, pod)
	}
	return found
}

// keep remembers the record a Pod left, unless a newer one did. A Pod that was killed leaves none, and other programs
// leave other words.
func (r runs) keep(of place, pod kube.Pod) {
	for _, status := range pod.Status.ContainerStatuses {
		ended := status.State.Terminated
		if ended == nil || validTime(ended.FinishedAt) <= r.records[of].at {
			continue
		}
		job := new(jobsv1.Job)
		_, err := wirejson.Unmarshal([]byte(ended.Message), job, wirejson.ReadOptions{Strict: true})
		if err == nil && job.GetName() == "jobs/"+of.key {
			r.records[of] = record{at: ended.FinishedAt, job: job}
		}
	}
}

func placeOf(meta kube.Meta) place { return place{namespace: meta.Namespace, key: workloadKey(meta)} }

func finished(list *kube.List[kube.Pod]) []kube.Pod {
	if list == nil {
		return nil
	}
	return list.Items[:min(len(list.Items), maxObjects)]
}

func validTime(text string) string {
	if timePattern.MatchString(text) {
		return text
	}
	return ""
}

// succeededAt is when the last container of a succeeded Pod ended, "" for any other Pod.
func succeededAt(pod kube.Pod) string {
	if pod.Status.Phase != "Succeeded" {
		return ""
	}
	last := ""
	for _, status := range pod.Status.ContainerStatuses {
		ended := status.State.Terminated
		if ended == nil || ended.ExitCode != 0 {
			return ""
		}
		last = max(last, validTime(ended.FinishedAt))
	}
	if last == "" {
		return validTime(pod.Status.StartTime)
	}
	return last
}

// row says how a CronJob's last scheduled run went, and which recovery to remember, "" for none.
func (r runs) row(schedule kube.CronJob, key, remembered string) (*telemetry.WorkloadObservation, string) {
	scheduled, succeeded := schedule.Status.LastScheduleTime, schedule.Status.LastSuccessfulTime
	if (scheduled != "" && at(scheduled) == nil) || (succeeded != "" && at(succeeded) == nil) {
		return &telemetry.WorkloadObservation{WorkloadKey: key, State: unknown}, ""
	}
	of := place{namespace: schedule.Metadata.Namespace, key: key}
	recovery := r.recovery(of, scheduled, succeeded, remembered)
	if recovery != "" {
		succeeded = recovery
	}
	active := int32(min(len(schedule.Status.Active), math.MaxInt32))
	underWay := active > 0 && !r.failedBefore(of, scheduled, max(succeeded, r.succeeded[of], validTime(remembered)))
	row := &telemetry.WorkloadObservation{
		WorkloadKey:      key,
		State:            scheduleState(underWay, schedule.Spec.Suspend, scheduled, succeeded),
		Suspended:        &schedule.Spec.Suspend,
		ActiveCount:      &active,
		LastScheduleTime: at(scheduled),
		LastSuccessTime:  at(succeeded),
		Job:              r.records[of].job,
	}
	if row.GetState() == degraded {
		row.LastFailure, row.LastExitCode = failure(r.failed[of], succeeded)
	}
	return row, recovery
}

// failedBefore: a run before the one at `scheduled` failed, and none succeeded since. While the next try is under way,
// the last one that ended says how the job stands: one that is tried again every hour has not recovered each time.
func (r runs) failedBefore(of place, scheduled, succeeded string) bool {
	return slices.ContainsFunc(r.failed[of], func(pod kube.Pod) bool {
		started := validTime(pod.Status.StartTime)
		return started > succeeded && started < scheduled
	})
}

// scheduleState: a run that was due after the last success and is not under way failed. A schedule that never ran is
// ready, a suspended one stopped.
func scheduleState(underWay, suspended bool, scheduled, succeeded string) string {
	switch {
	case underWay:
		return starting
	case scheduled != "" && succeeded < scheduled:
		return degraded
	case suspended:
		return stopped
	}
	return ready
}

// recovery finds a run started by hand or by a release that succeeded after the scheduled one failed: Kubernetes notes
// only scheduled successes, so a CronJob that runs seldom would otherwise stay degraded until its next turn. It is
// remembered until Kubernetes notes a newer success, because the Pod that proves it goes away.
func (r runs) recovery(of place, scheduled, succeeded, remembered string) string {
	recovered := max(r.succeeded[of], validTime(remembered))
	if scheduled == "" || (succeeded != "" && succeeded >= scheduled) || recovered <= scheduled {
		return ""
	}
	for _, pod := range r.failed[of] {
		if recovered <= validTime(pod.Status.StartTime) {
			return ""
		}
	}
	return recovered
}

// failure says why the newest failed Pod since the last success ended: the Pod's own reason first, then its container's.
func failure(pods []kube.Pod, since string) (reason *string, code *int32) {
	newest := kube.Pod{}
	for _, pod := range pods {
		if started := validTime(pod.Status.StartTime); started > since && started > newest.Status.StartTime {
			newest = pod
		}
	}
	const maxExitCode = 255
	text := map[string]string{"Evicted": "evicted", "DeadlineExceeded": "deadline_exceeded"}[newest.Status.Reason]
	for _, status := range newest.Status.ContainerStatuses {
		ended := status.State.Terminated
		if ended == nil || ended.ExitCode == 0 {
			continue
		}
		if ended.ExitCode > 0 && ended.ExitCode <= maxExitCode {
			exit := int32(ended.ExitCode)
			code = &exit
		}
		switch {
		case text != "":
		case ended.Reason == "OOMKilled":
			text = "oom_killed"
		default:
			text = "error"
		}
		break
	}
	if text != "" {
		reason = &text
	}
	return reason, code
}
