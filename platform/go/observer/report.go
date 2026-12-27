// Package observer sends Fleet a bounded report of the server every five minutes: the node, the workloads and what the
// services say of themselves, without any content. It runs no command and changes nothing.
package observer

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"time"

	goservice "github.com/ziyixi/todofy/packages/go-service"
	"github.com/ziyixi/todofy/platform/go/answer"
	"github.com/ziyixi/todofy/platform/go/kube"
	"github.com/ziyixi/todofy/platform/go/newsletter"
	"github.com/ziyixi/todofy/platform/go/runtimeapi"
	"github.com/ziyixi/todofy/platform/go/systemd"
	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
	"github.com/ziyixi/todofy/proto/go/wirejson"
	runtimev1 "github.com/ziyixi/todofy/proto/platform/runtime/v1"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"
)

// maxReport is what Fleet accepts. Optional observations never cost the report its place in it.
const maxReport = 64 << 10

var k3sVersion = regexp.MustCompile(`\Av(\d{1,4})\.(\d{1,4})\.(\d{1,4})\+k3s(\d{1,4})\z`)

// Sources are what a report is read from. A nil one is not configured or cannot be used: its section says so.
type Sources struct {
	Host       Host
	Cluster    *kube.Client
	Newsletter newsletter.Monitor
	Runtime    *goservice.Dependency
	// Daemons are the host services the snapshot has.
	Daemons map[string]*telemetry.Daemon
}

// Identity is what a report says of its sender.
type Identity struct {
	HostKey string
	Epoch   int32
}

// memory is what one report leaves for the next: a time by workload.
type memory struct {
	// recovered are the CronJobs that a run outside their schedule repaired (schedule.go).
	recovered map[string]string
	// refused are the deliveries that did not arrive (deliveries.go).
	refused map[string]string
}

// observe reads everything once. What it returns to remember replaces what was; a nil part was not learned and leaves it.
func (s Sources) observe(ctx context.Context, from Identity, sequence int32, before memory, now func() time.Time) (*telemetry.HostReport, memory) {
	cluster, kubelets := newsletterCluster(ctx, s.Cluster)
	inventory, pods, after := s.inventory(ctx, before, now)
	report := &telemetry.HostReport{
		Version:           "fleet-report-v1",
		HostKey:           from.HostKey,
		Epoch:             from.Epoch,
		Sequence:          sequence,
		ReceiptId:         receiptID(),
		ObservationTime:   timestamppb.New(now().Truncate(time.Second)),
		Daemons:           systemd.AllDaemons(s.Daemons),
		ConfiguredDaemons: s.Daemons,
		Cluster:           cluster,
		Newsletter:        newsletterSection(ctx, s.Newsletter),
		DiskUsedPercent:   s.Host.diskPercent(),
		MemoryUsedPercent: s.Host.memoryPercent(),
		Runtime:           runtimeSection(ctx, s.Runtime, from.HostKey, now),
		Metrics:           s.metrics(ctx, pods),
		WorkloadInventory: inventory,
		HostComponents:    components(PinnedK3s, kubelets),
	}
	if sha := goservice.SourceSHA(goservice.BuildInfoPath()); sha != "" {
		report.ObserverSourceSha = &sha
	}
	return report, after
}

func (s Sources) inventory(ctx context.Context, before memory, now func() time.Time) (*telemetry.WorkloadInventory, []kube.Pod, memory) {
	var after memory
	inventory, pods, recovered := readWorkloads(ctx, s.Cluster).inventory(before.recovered)
	if inventory.GetState() == observed {
		after.recovered = recovered
	}
	if inventory.GetState() != unavailable {
		after.refused = readDeliveries(ctx, s.Cluster).add(inventory, before.refused, now().UTC().Format(time.RFC3339))
	}
	if _, err := wirejson.Marshal(inventory, wirejson.WriteOptions{}); err != nil {
		return incomplete(unavailable), nil, memory{}
	}
	return inventory, pods, after
}

// receiptID is a random UUID of version 4, frozen into the report so that a second send is the same report.
func receiptID() string {
	var id [16]byte
	_, _ = rand.Read(id[:]) // It never fails (crypto/rand).
	id[6], id[8] = id[6]&0x0f|0x40, id[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
}

func (s Sources) metrics(ctx context.Context, pods []kube.Pod) *telemetry.NodeMetrics {
	metrics := s.Host.node()
	if metrics == nil {
		return nil
	}
	metrics.Workloads = measure(ctx, s.Cluster, pods)
	if _, err := wirejson.Marshal(metrics, wirejson.WriteOptions{}); err != nil {
		return nil
	}
	return metrics
}

// encode writes the report in at most limit bytes, without its optional observations one after another as needed.
func encode(report *telemetry.HostReport, limit int) ([]byte, error) {
	shorten := []func(){
		func() {},
		func() {
			for _, row := range report.GetWorkloadInventory().GetJobs() {
				row.Job = nil
			}
		},
		func() { report.WorkloadInventory = incomplete(truncated) },
		func() { report.WorkloadInventory = nil },
		func() {
			if report.Metrics != nil {
				report.Metrics.Workloads = nil
			}
		},
		func() { report.Metrics = nil },
	}
	for _, step := range shorten {
		step()
		raw, err := wirejson.Marshal(report, wirejson.WriteOptions{})
		if err != nil || len(raw) <= limit {
			return raw, err
		}
	}
	return nil, errors.New("report_too_large")
}

// newsletterCluster says how the Newsletter engine's Deployment and the nodes do, and which kubelets the nodes run.
func newsletterCluster(ctx context.Context, cluster *kube.Client) (*telemetry.Cluster, []string) {
	failed := &telemetry.Cluster{State: unavailable}
	if cluster == nil {
		return failed, nil
	}
	deployment, err := cluster.Deployment(ctx, "newsletter")
	if err != nil {
		return failed, nil
	}
	nodes, err := cluster.Nodes(ctx)
	if err != nil {
		return failed, nil
	}
	pods, err := cluster.PodsOf(ctx, "newsletter")
	if err != nil {
		return failed, nil
	}
	kubelets := make([]string, 0, len(nodes.Items))
	allReady := len(nodes.Items) > 0
	for _, node := range nodes.Items {
		kubelets = append(kubelets, node.Status.NodeInfo.KubeletVersion)
		allReady = allReady && slices.Contains(node.Status.Conditions, kube.Condition{Type: "Ready", Status: "True"})
	}
	restarts := int64(0)
	for _, pod := range pods.Items {
		for _, status := range pod.Status.ContainerStatuses {
			restarts += status.RestartCount
		}
	}
	desired, _ := counted(deployment.Spec.Replicas, 1)
	running, _ := counted(deployment.Status.ReadyReplicas, 0)
	total := int32(min(max(restarts, 0), math.MaxInt32))
	section := &telemetry.Cluster{State: degraded, ReadyCount: &running, DesiredCount: &desired, RestartCount: &total}
	if allReady && running == 1 && desired == 1 {
		section.State = ready
	}
	return section, kubelets
}

// components compares the nodes' K3s with the version the image was built with; none when it carries no pin.
func components(pinned string, kubelets []string) []*telemetry.HostComponent {
	if pinned == "" {
		return nil
	}
	wanted, state := release(pinned), "current"
	if wanted == nil || len(kubelets) == 0 {
		state = unknown
	}
	for _, kubelet := range kubelets {
		switch running := release(kubelet); {
		case running == nil:
			state = unknown
		case state != unknown && slices.Compare(running, wanted) < 0:
			state = "outdated"
		}
	}
	return []*telemetry.HostComponent{{Component: "k3s", State: state}}
}

func release(version string) []int {
	parts := k3sVersion.FindStringSubmatch(version)
	if parts == nil {
		return nil
	}
	numbers := make([]int, 0, len(parts)-1)
	for _, part := range parts[1:] {
		number, _ := strconv.Atoi(part)
		numbers = append(numbers, number)
	}
	return numbers
}

// newsletterSection is the engine's status in the report's words.
func newsletterSection(ctx context.Context, engine newsletter.Monitor) *telemetry.Newsletter {
	failed := &telemetry.Newsletter{State: unavailable, DrainState: unknown}
	status, err := engine.Status(ctx)
	if err != nil {
		return failed
	}
	outcomes, err := status.Outcomes()
	if err != nil {
		return failed
	}
	section := &telemetry.Newsletter{
		State:         unavailable,
		WorkerHealthy: &status.WorkerHealthy,
		DrainState:    status.DrainState,
		QueuedCount:   &status.Queued,
		InflightCount: &status.Inflight,
		UnknownCount:  &status.Unknown,
	}
	if status.WorkerHealthy {
		section.State = "healthy"
	}
	if outcomes == nil {
		return section
	}
	section.UnknownByKind, section.UnknownRevision = outcomes.UnknownByKind, &outcomes.UnknownRevision
	if outcomes.DeliveryState != "" {
		section.LatestDeliveryState = &outcomes.DeliveryState
		section.LatestDeliveryTime = timestamppb.New(outcomes.DeliveryTime.Truncate(time.Millisecond))
	}
	section.ConfigSync = configSync(status.ConfigSync())
	section.DailyRun = dailyRun(engine.DailyRun(ctx))
	return section
}

// configSync is the configuration poller's account; an account in another form says only that it is.
func configSync(raw json.RawMessage) *telemetry.NewsletterConfigSync {
	if raw == nil {
		return nil
	}
	sync := new(telemetry.NewsletterConfigSync)
	if !readConfigSync(raw, sync) {
		code := "CONFIG_STATUS_UNAVAILABLE"
		return &telemetry.NewsletterConfigSync{Error: &code}
	}
	return sync
}

func readConfigSync(raw json.RawMessage, sync *telemetry.NewsletterConfigSync) bool {
	var fields answer.Object
	if json.Unmarshal(raw, &fields) != nil {
		return false
	}
	for name := range fields {
		if string(fields[name]) == "null" {
			delete(fields, name)
		}
	}
	// Strip retired poller fields so an observer rolling ahead of Newsletter still parses cleanly.
	for _, retired := range []string{"wanted_revision", "wanted_digest", "wanted_commit", "pinned_digest"} {
		delete(fields, retired)
	}
	for source, target := range map[string]string{"last_attempt": "last_attempt_time", "last_success": "last_success_time"} {
		if _, given := fields[source]; !given {
			continue
		}
		seconds, ok := answer.Field[float64](fields, source)
		if _, twice := fields[target]; !ok || twice || seconds < 0 || seconds >= maxSeconds {
			return false
		}
		fields[target], _ = json.Marshal(epoch(seconds).UTC().Format("2006-01-02T15:04:05.000Z"))
		delete(fields, source)
	}
	return readWire(fields, sync)
}

// maxSeconds is the year 10000, which no timestamp reaches.
const maxSeconds = 253402300800

// epoch reads the engine's clock, seconds with a fraction, to the microsecond it was taken with.
func epoch(seconds float64) time.Time {
	whole, fraction := math.Modf(seconds)
	return time.Unix(int64(whole), int64(math.RoundToEven(fraction*1e6))*int64(time.Microsecond))
}

func readWire(fields answer.Object, message proto.Message) bool {
	raw, err := json.Marshal(fields)
	if err != nil {
		return false
	}
	_, err = wirejson.Unmarshal(raw, message, wirejson.ReadOptions{Strict: true})
	return err == nil
}

// dailyRun is how the newest scheduled run ended. The engine writes a code it does not know as "".
func dailyRun(fields answer.Object) *telemetry.NewsletterDailyRun {
	if fields == nil {
		return nil
	}
	for name := range fields {
		if string(fields[name]) == `""` {
			delete(fields, name)
		}
	}
	run := new(telemetry.NewsletterDailyRun)
	if !readWire(fields, run) {
		return nil
	}
	return run
}

// runtimeSection is the status daemon's answer when it is about this host, whole and fresh; else null.
func runtimeSection(ctx context.Context, daemon *goservice.Dependency, hostKey string, now func() time.Time) *runtimev1.NodeStatus {
	if daemon == nil {
		return nil
	}
	status, err := runtimeapi.RuntimeClient{Dependency: daemon}.GetNodeStatus(ctx, &runtimev1.GetNodeStatusRequest{Name: "nodeStatus"})
	if err != nil || status.GetNodeKey() != hostKey {
		return nil
	}
	times := []*timestamppb.Timestamp{status.GetObservedAt()}
	previous := ""
	for _, workload := range status.GetWorkloads() {
		key, release := workload.GetWorkloadKey(), workload.GetRelease()
		if key <= previous || workload.GetName() != "workloads/"+key ||
			!belongs(release.GetDesired(), key) || !belongs(release.GetActual(), key) {
			return nil
		}
		previous = key
		times = append(times, workload.GetObservedAt(), release.GetObservedAt())
	}
	const maxAge, clockSkew = time.Minute, 2 * time.Minute
	for _, observed := range times {
		if age := now().Sub(observed.AsTime()); age > maxAge || age < -clockSkew {
			return nil
		}
	}
	return status
}

func belongs(target *runtimev1.ReleaseTarget, key string) bool {
	return target == nil || target.GetWorkloadKey() == key
}
