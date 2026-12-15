package main

import (
	"bufio"
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// unitLines reads one unit template as section → its key=value lines, in order.
func unitLines(t *testing.T, name string) map[string][]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("units", name))
	if err != nil {
		t.Fatalf("unit %s: %v", name, err)
	}
	sections, section := map[string][]string{}, ""
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		switch {
		case line == "" || strings.HasPrefix(line, "#"):
		case strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]"):
			section = line
			sections[section] = sections[section][:0:0]
		default:
			if section == "" {
				t.Fatalf("unit %s: line outside a section", name)
			}
			sections[section] = append(sections[section], line)
		}
	}
	return sections
}

func TestUnitKeyLines(t *testing.T) {
	cases := []struct {
		unit    string
		section string
		lines   []string
		install bool
	}{
		{PathUnit, "[Path]", []string{
			"PathChanged=/var/lib/personal-cloud/host-converge/request/request.json", "Unit=" + ServiceUnit,
			"TriggerLimitIntervalSec=0",
		}, true},
		{ServiceUnit, "[Unit]", []string{"StartLimitIntervalSec=0", "After=network-online.target k3s.service"}, false},
		{ServiceUnit, "[Service]", []string{
			"Type=oneshot", "ExecStart=/usr/local/libexec/personal-cloud/host-agent run",
			"Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin", "TimeoutStartSec=1800", "KillMode=mixed",
			"TimeoutStopSec=900", "ProtectSystem=strict", "NoNewPrivileges=true",
		}, false},
		{RecoverUnit, "[Unit]", []string{
			"ConditionPathExists=/var/lib/personal-cloud/converge", "After=network-online.target k3s.service",
			"StartLimitIntervalSec=0",
		}, true},
		{RecoverUnit, "[Service]", []string{
			"Type=oneshot", "ExecStart=/usr/local/libexec/personal-cloud/host-agent recover",
			"Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin", "TimeoutStartSec=1800", "KillMode=mixed",
			"TimeoutStopSec=900", "ProtectSystem=strict", "NoNewPrivileges=true",
		}, true},
	}
	for _, tc := range cases {
		t.Run(tc.unit+tc.section, func(t *testing.T) {
			sections := unitLines(t, tc.unit)
			for _, line := range tc.lines {
				if !slices.Contains(sections[tc.section], line) {
					t.Errorf("%s %s lacks %q", tc.unit, tc.section, line)
				}
			}
			if _, ok := sections["[Install]"]; ok != tc.install {
				t.Errorf("%s [Install] present %v, want %v", tc.unit, ok, tc.install)
			}
			if tc.install && !slices.Contains(sections["[Install]"], "WantedBy=multi-user.target") {
				t.Errorf("%s is not wanted by multi-user.target", tc.unit)
			}
		})
	}
}

// sandboxWriteSet is everything the converge units leave writable: what converge changes (K3s's binary, data and
// configuration, the units, the connector slots, helper and agent, the observer's AppArmor profile, root's records)
// and the kernel's security file system to load the profile, which a host may lack ("-"). Nothing else: not the
// daemon's state root, nor files converge never manages.
var sandboxWriteSet = []string{
	"-/sys/kernel/security", "/etc/apparmor.d", "/etc/rancher/k3s", "/etc/systemd/system", "/usr/local/bin",
	"/usr/local/libexec/personal-cloud", "/var/lib/personal-cloud", "/var/lib/rancher/k3s",
}

// TestUnitSandboxesMatch: the run and the recovery run the same agent under the same sandbox and limits, and that
// sandbox's write set is exactly sandboxWriteSet.
func TestUnitSandboxesMatch(t *testing.T) {
	run, recovery := unitLines(t, ServiceUnit)["[Service]"], unitLines(t, RecoverUnit)["[Service]"]
	strip := func(lines []string) []string {
		return slices.DeleteFunc(slices.Clone(lines), func(line string) bool { return strings.HasPrefix(line, "ExecStart=") })
	}
	if !slices.Equal(strip(run), strip(recovery)) {
		t.Errorf("the service sections differ beyond ExecStart:\n%q\n%q", run, recovery)
	}
	var writable []string
	for _, line := range run {
		if path, ok := strings.CutPrefix(line, "ReadWritePaths="); ok {
			writable = append(writable, strings.Fields(path)...)
		}
	}
	slices.Sort(writable)
	if !slices.Equal(writable, sandboxWriteSet) {
		t.Errorf("ReadWritePaths %q, want %q", writable, sandboxWriteSet)
	}
}
