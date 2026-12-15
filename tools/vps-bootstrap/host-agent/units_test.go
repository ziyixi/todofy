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

// TestUnitSandboxesMatch: the run and the recovery run the same agent under the same sandbox and limits, and the
// paths a host may lack never fail the start.
func TestUnitSandboxesMatch(t *testing.T) {
	run, recovery := unitLines(t, ServiceUnit)["[Service]"], unitLines(t, RecoverUnit)["[Service]"]
	strip := func(lines []string) []string {
		return slices.DeleteFunc(slices.Clone(lines), func(line string) bool { return strings.HasPrefix(line, "ExecStart=") })
	}
	if !slices.Equal(strip(run), strip(recovery)) {
		t.Errorf("the service sections differ beyond ExecStart:\n%q\n%q", run, recovery)
	}
	for _, line := range run {
		if !strings.HasPrefix(line, "ReadWritePaths=") {
			continue
		}
		for _, path := range strings.Fields(strings.TrimPrefix(line, "ReadWritePaths=")) {
			optional := strings.HasPrefix(path, "-")
			want := path == "-/etc/NetworkManager/conf.d" || path == "-/sys/kernel/security"
			if optional != want {
				t.Errorf("ReadWritePaths %q: optional %v, want %v", path, optional, want)
			}
		}
	}
}
