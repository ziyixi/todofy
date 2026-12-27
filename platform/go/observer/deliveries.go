package observer

import (
	"context"
	"errors"
	"regexp"
	"slices"

	"github.com/ziyixi/todofy/platform/go/kube"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
)

// A workload may hold a release during a scheduled job. Match only the admission code, never report its text.
var releaseLock = regexp.MustCompile(`\b[A-Z][A-Z0-9_]*_RELEASE_LOCKED\b`)

// succeeded is how a Kustomization records an applied attempt.
const succeeded = "ReconciliationSucceeded"

// deliveries are what Flux applies, as job rows beside the CronJobs (contracts/fleet-report-v1): each Kustomization with
// a monitoring alias, whose runs are the versions it was given. Nothing else says that Flux could not take or apply one,
// because the workloads go on with the version from before.
type deliveries struct {
	kustomizations []kube.Kustomization
	sources        map[kube.SourceRef]kube.Source
}

// readDeliveries makes three list reads, and is nil when one of them fails. A cluster without Flux has no deliveries.
func readDeliveries(ctx context.Context, cluster *kube.Client) *deliveries {
	kustomizations, ok := everything(cluster.Kustomizations(ctx))
	if !ok {
		return nil
	}
	read := &deliveries{kustomizations: kustomizations, sources: map[kube.SourceRef]kube.Source{}}
	for kind, collection := range map[string]string{"GitRepository": "gitrepositories", "OCIRepository": "ocirepositories"} {
		sources, ok := everything(cluster.Sources(ctx, collection))
		if !ok {
			return nil
		}
		for _, source := range sources {
			read.sources[kube.SourceRef{Kind: kind, Name: source.Metadata.Name}] = source
		}
	}
	return read
}

// everything is a list's items, if none of them is missing.
func everything[T any](list *kube.List[T], err error) ([]T, bool) {
	if errors.Is(err, kube.ErrMissing) {
		return nil, true
	}
	if err != nil || list.Items == nil || partial(list, len(list.Items)) {
		return nil, false
	}
	return list.Items, true
}

// add gives the inventory a job row per delivery. refused are the aliases that the report before saw refused, and since
// when; the ones to remember come back, nil when nothing was learned.
func (d *deliveries) add(inventory *telemetry.WorkloadInventory, refused map[string]string, now string) map[string]string {
	if inventory.GetState() == unavailable {
		return nil
	}
	if d == nil {
		inventory.State = truncated
		return nil
	}
	taken := map[string]bool{"": true}
	for _, row := range slices.Concat(inventory.GetWorkloads(), inventory.GetJobs()) {
		taken[row.GetWorkloadKey()] = true
	}
	still := map[string]string{}
	for _, item := range d.kustomizations {
		key := workloadKey(item.Metadata)
		if taken[key] {
			inventory.State = truncated
			continue
		}
		taken[key] = true
		since, before := refused[key]
		row, isRefused := d.row(item, key, before)
		if isRefused {
			still[key] = now
			if before {
				still[key] = since
			}
		}
		inventory.Jobs = append(inventory.Jobs, label(row, item.Metadata, nil))
	}
	if len(inventory.GetJobs()) > maxJobs {
		inventory.State = truncated
	}
	inventory.Jobs = sorted(inventory.GetJobs(), maxJobs)
	return still
}

// row says how a delivery stands, and whether its newest version was refused. One refusal is no failure yet: a registry
// that answers badly once is asked again within a minute, so the report before must have seen it too.
func (d *deliveries) row(item kube.Kustomization, key string, refusedBefore bool) (*telemetry.WorkloadObservation, bool) {
	none := int32(0)
	row := &telemetry.WorkloadObservation{WorkloadKey: key, State: unknown, Suspended: &item.Spec.Suspend, ActiveCount: &none}
	for place, attempt := range item.Status.History {
		if place == 0 {
			row.LastScheduleTime = at(attempt.FirstReconciled)
		}
		if attempt.LastReconciledStatus == succeeded {
			row.LastSuccessTime = at(attempt.FirstReconciled)
			break
		}
	}
	wanted, seen := item.Metadata.Generation, item.Status.ObservedGeneration
	switch refused := d.refused(item); {
	case wanted == nil:
	case item.Spec.Suspend:
		row.State = stopped
	case refused && refusedBefore:
		row.State = degraded
		return row, true
	case refused:
		row.State = starting
		return row, true
	case seen != nil && *seen == *wanted && readiness(item.Status.Conditions) == "True":
		row.State = ready
	default:
		row.State = starting
	}
	return row, false
}

// refused is whether the newest version did not arrive: its source cannot be read or verified (which leaves the
// Kustomization ready, on the version from before), it cannot be applied, or what it applied did not get ready. While Flux
// tries again Ready is Unknown, for as long as the timeout, so then the last attempt that ended counts.
func (d *deliveries) refused(item kube.Kustomization) bool {
	if source, found := d.sources[item.Spec.SourceRef]; found && readiness(source.Status.Conditions) == "False" {
		return true
	}
	for _, condition := range item.Status.Conditions {
		if condition.Type == "Ready" && condition.Status != "True" && releaseLock.MatchString(condition.Message) {
			return false
		}
	}
	switch history := item.Status.History; readiness(item.Status.Conditions) {
	case "True":
		return false
	case "False":
		return true
	default:
		return len(history) > 0 && history[0].LastReconciledStatus != succeeded
	}
}

// readiness is the status of the Ready condition: True, False, or Unknown while Flux works on it.
func readiness(conditions []kube.FluxCondition) string {
	for _, condition := range conditions {
		if condition.Type == "Ready" {
			return condition.Status
		}
	}
	return "Unknown"
}
