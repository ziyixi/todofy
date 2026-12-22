package observer

import (
	"cmp"
	"context"
	"regexp"
	"slices"
	"strconv"

	"github.com/ziyixi/todofy/platform/go/kube"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
)

const (
	// maxObjects is how many objects one list may hold; the reads ask for no more.
	maxObjects    = 64
	maxContainers = 16
	maxUsage      = 16
	maxCores      = 4096
)

var (
	keyPattern    = regexp.MustCompile(`\A[a-z][a-z0-9_-]{0,31}\z`)
	cpuPattern    = regexp.MustCompile(`\A([0-9]{1,15})([num]?)\z`)
	memoryPattern = regexp.MustCompile(`\A([0-9]{1,18})(Ki|Mi|Gi|Ti|k|M|G|T|)\z`)

	cpuScale    = map[string]float64{"n": 1e-9, "u": 1e-6, "m": 1e-3, "": 1}
	memoryScale = map[string]float64{
		"": 1, "k": 1e3, "M": 1e6, "G": 1e9, "T": 1e12,
		"Ki": 1 << 10, "Mi": 1 << 20, "Gi": 1 << 30, "Ti": 1 << 40,
	}
)

// podName is a Pod's identity. It stays inside; reports carry the workload's public alias.
type podName struct{ namespace, name string }

func nameOf(meta kube.Meta) podName { return podName{namespace: meta.Namespace, name: meta.Name} }

// workloadKey is an object's public alias, "" without a valid one: never its name or another label.
func workloadKey(meta kube.Meta) string {
	if key := meta.Labels[kube.WorkloadLabel]; keyPattern.MatchString(key) {
		return key
	}
	return ""
}

// currentPods leaves out Pods that are being deleted and completed Jobs: they no longer count or use anything.
func currentPods(pods []kube.Pod) []kube.Pod {
	return slices.DeleteFunc(slices.Clone(pods), func(pod kube.Pod) bool {
		return pod.Metadata.DeletionTimestamp != nil || pod.Status.Phase == "Succeeded" || pod.Status.Phase == "Failed"
	})
}

// aliases finds each current Pod's workload; nil when a Pod has none, or two namespaces share one.
func aliases(pods []kube.Pod) map[podName]string {
	found := make(map[podName]string, len(pods))
	namespaces := map[string]string{}
	for _, pod := range pods {
		key, name := workloadKey(pod.Metadata), nameOf(pod.Metadata)
		if key == "" || name.namespace == "" || name.name == "" || found[name] != "" {
			return nil
		}
		if namespace, ok := namespaces[key]; ok && namespace != name.namespace {
			return nil
		}
		namespaces[key], found[name] = name.namespace, key
	}
	return found
}

type use struct {
	key    string
	cores  float64
	memory float64
}

// workloadUsage sums the Pods' use by workload, the largest by memory when there are more than a report carries. One
// malformed item discards the reading.
func workloadUsage(metrics *kube.List[kube.PodMetrics], pods []kube.Pod) []*telemetry.WorkloadUsage {
	selected := aliases(pods)
	if metrics == nil || len(metrics.Items) > maxObjects || metrics.Metadata.Continue != "" || selected == nil {
		return nil
	}
	var uses []*use
	seen := map[podName]bool{}
	for _, item := range metrics.Items {
		name := nameOf(item.Metadata)
		if seen[name] || len(item.Containers) > maxContainers {
			return nil
		}
		seen[name] = true
		key := selected[name]
		if key == "" {
			continue
		}
		at := slices.IndexFunc(uses, func(use *use) bool { return use.key == key })
		if at < 0 {
			at, uses = len(uses), append(uses, &use{key: key})
		}
		for _, container := range item.Containers {
			cores, coresRead := quantity(cpuPattern, cpuScale, container.Usage.CPU)
			memory, memoryRead := quantity(memoryPattern, memoryScale, container.Usage.Memory)
			if !coresRead || !memoryRead {
				return nil
			}
			uses[at].cores += cores
			uses[at].memory += memory
		}
	}
	slices.SortStableFunc(uses, func(a, b *use) int { return cmp.Compare(b.memory, a.memory) })
	uses = uses[:min(len(uses), maxUsage)]
	slices.SortFunc(uses, func(a, b *use) int { return cmp.Compare(a.key, b.key) })
	rows := make([]*telemetry.WorkloadUsage, 0, len(uses))
	for _, use := range uses {
		if use.cores > maxCores || use.memory > maxExact {
			return nil
		}
		rows = append(rows, &telemetry.WorkloadUsage{
			WorkloadKey: use.key, CpuCores: *rounded(use.cores, 4), MemoryBytes: use.memory,
		})
	}
	return rows
}

func quantity(pattern *regexp.Regexp, scale map[string]float64, text string) (float64, bool) {
	parts := pattern.FindStringSubmatch(text)
	if parts == nil {
		return 0, false
	}
	number, err := strconv.ParseFloat(parts[1], 64)
	return number * scale[parts[2]], err == nil
}

// measure reads the workloads' use; none without Pods, metrics-server or its read-only grant.
func measure(ctx context.Context, cluster *kube.Client, pods []kube.Pod) []*telemetry.WorkloadUsage {
	if cluster == nil || len(pods) == 0 {
		return nil
	}
	metrics, err := cluster.PodMetrics(ctx)
	if err != nil {
		return nil
	}
	return workloadUsage(metrics, pods)
}
