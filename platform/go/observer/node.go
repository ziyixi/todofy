package observer

import (
	"io"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"

	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
)

// Host is where the node's kernel files and filesystems are mounted. Only numbers read there leave this package, never
// an interface's name, a path or a file's contents. Cumulative counters are reported raw; Fleet derives rates from two
// reports of one boot.
type Host struct {
	// Proc is the Pod's own /proc: its kernel-wide files are the host's, and ZFS's arcstats is there on a host with ZFS.
	Proc string
	// Meminfo and NetDev are the host's own files, mounted read-only. A Pod's /proc/net/dev is its own namespace's, so
	// the host's comes from PID 1.
	Meminfo string
	NetDev  string
	// Filesystems are statvfs targets by role; nothing below them is listed or read.
	Filesystems map[string]string
}

// ThisHost is where the manifest mounts them (platform/k3s/platform/observer.yaml).
var ThisHost = Host{
	Proc:    "/proc",
	Meminfo: "/host-meminfo",
	NetDev:  "/host-net-dev",
	Filesystems: map[string]string{
		"root":  "/host-fs/root",
		"k3s":   "/host-fs/k3s",
		stateFS: "/var/lib/observer",
	},
}

const (
	stateFS = "state"
	// maxFile bounds a kernel file; /proc/stat may go on, its first lines are what counts.
	maxFile = 64 << 10
	// maxExact is the largest whole number a double carries exactly.
	maxExact       = 1<<53 - 1
	ticksPerSecond = 100 // USER_HZ, a constant of the kernel's interface on every architecture Linux runs on here.
	maxInterfaces  = 64
	maxCPUs        = 4096
)

var (
	bootPattern     = regexp.MustCompile(`\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z`)
	physicalPattern = regexp.MustCompile(`\A(?:en|eth|wl|ww)[a-z0-9]{0,13}\z`)
	cpuLinePattern  = regexp.MustCompile(`\Acpu[0-9]{1,4}\z`)
)

// kernelFile is a kernel file's text, "" when it cannot be read or is longer than allowed.
func kernelFile(path string) string {
	text, whole := kernelPrefix(path)
	if !whole {
		return ""
	}
	return text
}

// kernelPrefix is a kernel file's first bytes, and whether they are all of it.
func kernelPrefix(path string) (text string, whole bool) {
	file, err := os.Open(path)
	if err != nil {
		return "", false
	}
	defer func() { _ = file.Close() }()
	raw, err := io.ReadAll(io.LimitReader(file, maxFile+1))
	if err != nil {
		return "", false
	}
	return string(raw[:min(len(raw), maxFile)]), len(raw) <= maxFile
}

// node reads what the kernel says about the host; nil without the boot's identity. A group that cannot be read is left
// out.
func (h Host) node() *telemetry.NodeMetrics {
	boot := strings.TrimSpace(kernelFile(filepath.Join(h.Proc, "sys/kernel/random/boot_id")))
	seconds, ok := decimals(kernelFile(filepath.Join(h.Proc, "uptime")), 1)
	if !ok || !bootPattern.MatchString(boot) || seconds[0] > maxExact {
		return nil
	}
	stat, _ := kernelPrefix(filepath.Join(h.Proc, "stat"))
	metrics := &telemetry.NodeMetrics{
		BootId:        boot,
		UptimeSeconds: seconds[0],
		Cpu:           cpuTimes(stat),
		Load:          loadAverage(kernelFile(filepath.Join(h.Proc, "loadavg"))),
		Memory:        h.memory(),
		Network:       networkCounters(kernelFile(h.NetDev)),
	}
	for role, path := range h.Filesystems {
		if usage := filesystem(path); usage != nil {
			if metrics.Filesystems == nil {
				metrics.Filesystems = map[string]*telemetry.FilesystemUsage{}
			}
			metrics.Filesystems[role] = usage
		}
	}
	return metrics
}

// decimals reads the first numbers of a text.
func decimals(text string, count int) ([]float64, bool) {
	fields := strings.Fields(text)
	if len(fields) < count {
		return nil, false
	}
	values := make([]float64, count)
	for i := range values {
		value, err := strconv.ParseFloat(fields[i], 64)
		if err != nil || !(value >= 0) {
			return nil, false
		}
		values[i] = value
	}
	return values, true
}

// whole reads digits only; a counter a double does not carry exactly is refused.
func whole(text string) (int64, bool) {
	value, err := strconv.ParseUint(text, 10, 64)
	return int64(min(value, maxExact)), err == nil && value <= maxExact
}

// cpuTimes reads /proc/stat's first lines: "cpu" is the sum, "cpu0" and on only count. The block must end within the
// text, or the count is unknown.
func cpuTimes(text string) *telemetry.CpuTimes {
	lines := strings.Split(text, "\n")
	total := []int64(nil)
	count, end := int32(0), false
	for _, line := range lines {
		if !strings.HasPrefix(line, "cpu") {
			end = line != ""
			break
		}
		fields := strings.Fields(line)
		switch {
		case fields[0] == "cpu":
			if total = ticks(fields[1:]); total == nil {
				return nil
			}
		case cpuLinePattern.MatchString(fields[0]):
			count++
		}
	}
	if !end || total == nil || count < 1 || count > maxCPUs {
		return nil
	}
	sum := int64(0)
	for _, value := range total {
		sum += value
	}
	milliseconds := func(value int64) float64 { return float64(value * 1000 / ticksPerSecond) }
	if milliseconds(sum) > maxExact {
		return nil
	}
	return &telemetry.CpuTimes{
		CpuCount:           count,
		TotalMilliseconds:  milliseconds(sum),
		IdleMilliseconds:   milliseconds(total[3]),
		IowaitMilliseconds: milliseconds(total[4]),
	}
}

// ticks are user, nice, system, idle, iowait, irq, softirq and steal; guest time is already in user.
func ticks(fields []string) []int64 {
	const states = 8
	if len(fields) < states {
		return nil
	}
	values := make([]int64, states)
	for i := range values {
		value, ok := whole(fields[i])
		// Eight of these times a thousand stay within an int64.
		if !ok || value > math.MaxInt64/(states*1000) {
			return nil
		}
		values[i] = value
	}
	return values
}

func loadAverage(text string) *telemetry.LoadAverage {
	const most = 1_000_000
	values, ok := decimals(text, 3)
	if !ok || values[0] > most || values[1] > most || values[2] > most {
		return nil
	}
	return &telemetry.LoadAverage{OneMinute: values[0], FiveMinutes: values[1], FifteenMinutes: values[2]}
}

// memory is the host's, from its own files: a container's cgroup is not in them.
func (h Host) memory() *telemetry.MemoryUsage {
	return memoryUsage(kernelFile(h.Meminfo), kernelFile(filepath.Join(h.Proc, "spl/kstat/zfs/arcstats")))
}

// memoryUsage counts as available what the kernel says plus the ZFS cache it would give up, never above the total.
func memoryUsage(meminfo, arcstats string) *telemetry.MemoryUsage {
	fields := map[string]int64{}
	for line := range strings.Lines(meminfo) {
		name, rest, _ := strings.Cut(line, ":")
		parts := strings.Fields(rest)
		if len(parts) != 2 || parts[1] != "kB" {
			continue
		}
		if value, ok := whole(parts[0]); ok && value <= maxExact>>10 {
			fields[name] = value << 10
		}
	}
	total, hasTotal := fields["MemTotal"]
	available, hasAvailable := fields["MemAvailable"]
	swap, hasSwap := fields["SwapTotal"]
	free, hasFree := fields["SwapFree"]
	if !hasTotal || !hasAvailable || !hasSwap || !hasFree || total < 1 || available > total || free > swap {
		return nil
	}
	return &telemetry.MemoryUsage{
		TotalBytes:     float64(total),
		AvailableBytes: float64(min(total, available+arcReclaimable(arcstats))),
		SwapTotalBytes: float64(swap),
		SwapFreeBytes:  float64(free),
	}
}

// arcReclaimable is the ZFS cache above its floor c_min, as htop and btop count it. The cache is not page cache, so
// MemAvailable leaves it out although the kernel shrinks it under pressure.
func arcReclaimable(text string) int64 {
	fields := map[string]int64{}
	for line := range strings.Lines(text) {
		parts := strings.Fields(line)
		if len(parts) != 3 || (parts[0] != "size" && parts[0] != "c_min") {
			continue
		}
		value, ok := whole(parts[2])
		if !ok {
			return 0
		}
		fields[parts[0]] = value
	}
	if len(fields) != 2 {
		return 0
	}
	return max(0, fields["size"]-fields["c_min"])
}

func filesystem(path string) *telemetry.FilesystemUsage {
	var stats syscall.Statfs_t
	if syscall.Statfs(path, &stats) != nil {
		return nil
	}
	unit := uint64(stats.Frsize)
	size, used, available := stats.Blocks*unit, (stats.Blocks-stats.Bfree)*unit, stats.Bavail*unit
	if size < 1 || size > maxExact || used+available > size {
		return nil
	}
	return &telemetry.FilesystemUsage{
		SizeBytes:      float64(size),
		UsedBytes:      float64(used),
		AvailableBytes: float64(available),
	}
}

// diskPercent is the fuller of the root and K3s filesystems, judged as Fleet's disk alert judges each; nil when neither
// can be read. The observer's own volume is left out: on ZFS it is a dataset of a few kilobytes.
func (h Host) diskPercent() *float64 {
	fullest := -1.0
	for role, path := range h.Filesystems {
		if role == stateFS {
			continue
		}
		if usage := filesystem(path); usage != nil && usage.GetUsedBytes()+usage.GetAvailableBytes() > 0 {
			fullest = max(fullest, usage.GetUsedBytes()/(usage.GetUsedBytes()+usage.GetAvailableBytes())*100)
		}
	}
	if fullest < 0 {
		return nil
	}
	return rounded(fullest, 1)
}

func (h Host) memoryPercent() *float64 {
	memory := h.memory()
	if memory == nil {
		return nil
	}
	return rounded((1-memory.GetAvailableBytes()/memory.GetTotalBytes())*100, 1)
}

// rounded keeps some decimals of the number's exact value.
func rounded(value float64, decimals int) *float64 {
	short, _ := strconv.ParseFloat(strconv.FormatFloat(value, 'f', decimals, 64), 64)
	return &short
}

// networkCounters sums the physical interfaces of a /proc/<pid>/net/dev; bridges, veths and tunnels are left out.
func networkCounters(text string) *telemetry.NetworkCounters {
	const (
		header    = 2
		columns   = 16
		maxLines  = 514
		sentBytes = 8
	)
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	if len(lines) < header || len(lines) > maxLines || !strings.Contains(lines[0], "|") {
		return nil
	}
	count, received, sent := int32(0), int64(0), int64(0)
	for _, line := range lines[header:] {
		name, rest, ok := strings.Cut(line, ":")
		values, whole := counters(strings.Fields(rest))
		if !ok || !whole || len(values) != columns {
			return nil
		}
		if physicalPattern.MatchString(strings.TrimSpace(name)) {
			count++
			received, sent = received+values[0], sent+values[sentBytes]
		}
	}
	if count > maxInterfaces || received > maxExact || sent > maxExact {
		return nil
	}
	return &telemetry.NetworkCounters{
		InterfaceCount: count,
		ReceiveBytes:   float64(received),
		TransmitBytes:  float64(sent),
	}
}

func counters(fields []string) ([]int64, bool) {
	values := make([]int64, len(fields))
	for i, field := range fields {
		value, ok := whole(field)
		if !ok {
			return nil, false
		}
		values[i] = value
	}
	return values, true
}
