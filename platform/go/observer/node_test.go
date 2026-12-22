package observer

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	telemetry "github.com/ziyixi/todofy/proto/fleet/telemetry/v1"
	"google.golang.org/protobuf/proto"
)

const (
	bootID = "5f0c8a52-7d1e-4b8a-9c3f-2a6b1d4e8f70"
	stat   = `cpu  1000 20 300 50000 400 0 30 0 0 0
cpu0 250 5 75 12500 100 0 8 0 0 0
cpu1 250 5 75 12500 100 0 7 0 0 0
intr 123 0 0
`
	netDev = `Inter-|   Receive |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 900 9 0 0 0 0 0 0 900 9 0 0 0 0 0 0
eth1:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0
  wlan0: 5000 50 0 0 0 0 0 0 7000 70 0 0 0 0 0 0
docker0: 111 1 0 0 0 0 0 0 222 2 0 0 0 0 0 0
veth1a2b3c4d: 555 5 0 0 0 0 0 0 666 6 0 0 0 0 0 0
flannel.1: 777 7 0 0 0 0 0 0 888 8 0 0 0 0 0 0
`
	meminfo = `MemTotal:       16000000 kB
MemFree:         1000000 kB
MemAvailable:    9000000 kB
SwapTotal:       4000000 kB
SwapFree:        3000000 kB
`
	// 4 GB of cache above its floor of half a GB; the rows beside them begin with the same letters.
	arcstats = `13 1 0x01 147 39984 1000000000 2000000000000
name                            type data
c                               4    6000000000
c_min                           4    500000000
c_max                           4    8000000000
size                            4    4500000000
compressed_size                 4    3000000000
`
)

// host is a machine of files; a change to "" takes one away.
func host(t *testing.T, changes map[string]string) Host {
	t.Helper()
	root := t.TempDir()
	files := map[string]string{
		"sys/kernel/random/boot_id": bootID + "\n",
		"uptime":                    "86400.25 300000.00\n",
		"stat":                      stat,
		"loadavg":                   "0.42 0.50 0.48 2/839 12345\n",
		"meminfo":                   meminfo,
		"net":                       netDev,
	}
	for name, text := range changes {
		files[name] = text
	}
	for name, text := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if text == "" {
			continue
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return Host{
		Proc: root, Meminfo: filepath.Join(root, "meminfo"), NetDev: filepath.Join(root, "net"),
		Filesystems: map[string]string{"root": filepath.Join(root, "absent"), "k3s": root, stateFS: root},
	}
}

func same[T proto.Message](t *testing.T, name string, got, want T) {
	t.Helper()
	if !proto.Equal(got, want) {
		t.Errorf("%s: %v, want %v", name, got, want)
	}
}

func TestReadsTheHostsOwnFiles(t *testing.T) {
	machine := host(t, nil)
	node := machine.node()
	filesystems := node.GetFilesystems()
	if usage := filesystems[stateFS]; len(filesystems) != 2 || usage.GetSizeBytes() < 1 ||
		usage.GetUsedBytes()+usage.GetAvailableBytes() > usage.GetSizeBytes() {
		t.Errorf("filesystems %v", filesystems)
	}
	node.Filesystems = nil
	same(t, "the node", node, &telemetry.NodeMetrics{
		BootId: bootID, UptimeSeconds: 86400.25,
		Cpu:  &telemetry.CpuTimes{CpuCount: 2, TotalMilliseconds: 517_500, IdleMilliseconds: 500_000, IowaitMilliseconds: 4_000},
		Load: &telemetry.LoadAverage{OneMinute: 0.42, FiveMinutes: 0.5, FifteenMinutes: 0.48},
		Memory: &telemetry.MemoryUsage{
			TotalBytes: 16_384_000_000, AvailableBytes: 9_216_000_000, SwapTotalBytes: 4_096_000_000, SwapFreeBytes: 3_072_000_000,
		},
		// Only what is a network card by its name; the names stay here.
		Network: &telemetry.NetworkCounters{InterfaceCount: 2, ReceiveBytes: 5000, TransmitBytes: 7000},
	})
	if used := machine.memoryPercent(); *used != 43.8 {
		t.Errorf("memory %v%%", *used)
	}
	if used := machine.diskPercent(); used == nil || *used < 0 || *used > 100 {
		t.Errorf("disk %v%%", used)
	}
	machine.Filesystems = map[string]string{stateFS: machine.Proc}
	if used := machine.diskPercent(); used != nil {
		t.Errorf("disk %v%% of the observer's own volume", *used)
	}
}

func TestAGroupThatCannotBeReadIsLeftOut(t *testing.T) {
	longer := func(text string) string { return text + strings.Repeat("x", maxFile) }
	for name, change := range map[string]struct {
		file, text string
		missing    func(*telemetry.NodeMetrics) bool
	}{
		"no load":             {"loadavg", "", func(n *telemetry.NodeMetrics) bool { return n.Load == nil }},
		"load is no number":   {"loadavg", "nan 1 1", func(n *telemetry.NodeMetrics) bool { return n.Load == nil }},
		"no such processor":   {"stat", "cpu  1 2 3 4 5 6 7 8\nintr 1\n", func(n *telemetry.NodeMetrics) bool { return n.Cpu == nil }},
		"processors cut off":  {"stat", strings.Split(stat, "intr")[0], func(n *telemetry.NodeMetrics) bool { return n.Cpu == nil }},
		"ticks are no number": {"stat", strings.Replace(stat, "1000", "x", 1), func(n *telemetry.NodeMetrics) bool { return n.Cpu == nil }},
		"more than there is":  {"meminfo", strings.Replace(meminfo, "9000000", "17000000", 1), func(n *telemetry.NodeMetrics) bool { return n.Memory == nil }},
		"no swap line":        {"meminfo", strings.Replace(meminfo, "SwapFree", "Other", 1), func(n *telemetry.NodeMetrics) bool { return n.Memory == nil }},
		"no card's table":     {"net", "garbage", func(n *telemetry.NodeMetrics) bool { return n.Network == nil }},
		"a short row":         {"net", netDev + "eth0: 1 2 3\n", func(n *telemetry.NodeMetrics) bool { return n.Network == nil }},
		"too long a table":    {"net", longer(netDev), func(n *telemetry.NodeMetrics) bool { return n.Network == nil }},
	} {
		node := host(t, map[string]string{change.file: change.text}).node()
		if node == nil || !change.missing(node) {
			t.Errorf("%s: %v", name, node)
		}
	}
	// Only the beginning of this one counts.
	if node := host(t, map[string]string{"stat": longer(stat)}).node(); node.GetCpu().GetCpuCount() != 2 {
		t.Errorf("a long stat: %v", node.GetCpu())
	}
	for _, change := range []map[string]string{
		{"sys/kernel/random/boot_id": ""}, {"sys/kernel/random/boot_id": "not-a-boot"}, {"uptime": ""}, {"uptime": "-1 0"},
	} {
		if node := host(t, change).node(); node != nil {
			t.Errorf("%v: %v", change, node)
		}
	}
}

func TestTheFilesystemsCacheIsAvailable(t *testing.T) {
	const zfs = "spl/kstat/zfs/arcstats"
	for name, change := range map[string]struct {
		text string
		want float64
	}{
		"above its floor":    {arcstats, 13_216_000_000},
		"more than there is": {strings.Replace(arcstats, "4500000000", "90000000000", 1), 16_384_000_000},
		"below its floor":    {strings.Replace(arcstats, "4500000000", "400000000", 1), 9_216_000_000},
		"no number":          {strings.Replace(arcstats, "4500000000", "lots", 1), 9_216_000_000},
		"no floor":           {strings.Replace(arcstats, "c_min ", "c_low ", 1), 9_216_000_000},
		"garbage":            {"garbage", 9_216_000_000},
	} {
		if got := host(t, map[string]string{zfs: change.text}).memory().GetAvailableBytes(); got != change.want {
			t.Errorf("%s: %v available", name, got)
		}
	}
}
