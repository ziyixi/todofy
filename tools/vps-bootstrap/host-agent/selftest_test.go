package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// layoutTestHost lays out the host-converge directories with their modes, owned as the test can own them, and gives
// the IDs those owners are; ok is false when the test cannot give a directory its exact owner and group.
func layoutTestHost(t *testing.T, marker bool) (Paths, IDs, bool) {
	t.Helper()
	paths, ids := PathsUnder(t.TempDir()), armIDs()
	for _, spec := range paths.Layout(ids) {
		mkdirArm(t, spec.Path)
		if err := os.Chmod(spec.Path, os.FileMode(spec.Mode)); err != nil {
			t.Fatal(err)
		}
		if os.Chown(spec.Path, spec.UID, spec.GID) != nil {
			return paths, ids, false
		}
	}
	if marker {
		writeArmFile(t, paths.Marker, []byte(Protocol+"\n"), 0o644)
	}
	return paths, ids, true
}

func TestSelftest(t *testing.T) {
	policy := fixtureBytes(t, "policy-production-test.json")
	needsWork(t, func() error { _, err := ParsePolicy(policy); return err }())
	cases := []struct {
		name   string
		policy []byte
		host   func(t *testing.T) (Paths, IDs, bool)
		want   string
	}{
		{"before the first arm", policy, emptyTestHost, CodeSelftestOK},
		{"drill policy", fixtureBytes(t, "policy-drill-test.json"), emptyTestHost, CodeSelftestOK},
		{"policy invalid", []byte("{}"), emptyTestHost, CodeSelftestPolicy},
		{"policy not JSON", []byte("policy"), emptyTestHost, CodeSelftestPolicy},
		{"armed layout", policy, func(t *testing.T) (Paths, IDs, bool) { return layoutTestHost(t, true) },
			CodeSelftestOK},
		{"armed host without its directories", policy, func(t *testing.T) (Paths, IDs, bool) {
			paths := PathsUnder(t.TempDir())
			writeArmFile(t, paths.Marker, []byte(Protocol+"\n"), 0o644)
			os.Remove(paths.RequestDir)
			return paths, armIDs(), true
		}, CodeSelftestLayout},
		{"status open to all", policy, changedLayout(false, func(t *testing.T, paths Paths, _ *IDs) {
			os.Chmod(paths.StatusDir, 0o755)
		}), CodeSelftestLayout},
		{"request directory a link", policy, changedLayout(false, func(t *testing.T, paths Paths, _ *IDs) {
			if err := os.Remove(paths.RequestDir); err != nil {
				t.Fatal(err)
			}
			replaceWithLink(t, paths.RequestDir, paths.StatusDir)
		}), CodeSelftestLayout},
		{"another owner", policy, changedLayout(false, func(_ *testing.T, _ Paths, ids *IDs) { ids.Daemon++ }),
			CodeSelftestLayout},
		{"another protocol", policy, changedLayout(true, func(t *testing.T, paths Paths, _ *IDs) {
			writeArmFile(t, paths.Marker, []byte("host-converge-v0\n"), 0o644)
		}), CodeSelftestLayout},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			paths, ids, ok := tc.host(t)
			if !ok {
				t.Skip("cannot give a directory its owner and group as this user")
			}
			got := Selftest(tc.policy, paths, ids)
			if got != (SelftestResult{Code: tc.want, Protocol: Protocol, Revision: AgentRevision}) {
				t.Errorf("got %+v, want %s", got, tc.want)
			}
		})
	}
}

func emptyTestHost(t *testing.T) (Paths, IDs, bool) { return PathsUnder(t.TempDir()), armIDs(), true }

// changedLayout is a correct layout (armed or not) with one change.
func changedLayout(marker bool, change func(t *testing.T, paths Paths, ids *IDs)) func(*testing.T) (Paths, IDs,
	bool,
) {
	return func(t *testing.T) (Paths, IDs, bool) {
		paths, ids, ok := layoutTestHost(t, marker)
		if ok {
			change(t, paths, &ids)
		}
		return paths, ids, ok
	}
}

func TestCmdSelftest(t *testing.T) {
	needsWork(t, func() error { _, err := ParsePolicy(fixtureBytes(t, "policy-production-test.json")); return err }())
	dir := t.TempDir()
	good, bad := filepath.Join(dir, "good.json"), filepath.Join(dir, "bad.json")
	writeArmFile(t, good, fixtureBytes(t, "policy-production-test.json"), 0o644)
	writeArmFile(t, bad, []byte("{}"), 0o644)
	big := filepath.Join(dir, "big.json")
	writeArmFile(t, big, bytes.Repeat([]byte(" "), MaxSmallFile+1), 0o644)
	root := t.TempDir()
	cases := []struct {
		name string
		args []string
		exit int
		code string
	}{
		{"ok", []string{"--policy", good, "--root", root}, exitOK, CodeSelftestOK},
		{"policy invalid", []string{"--policy", bad, "--root", root}, exitRefused, CodeSelftestPolicy},
		{"policy missing", []string{"--policy", filepath.Join(dir, "missing"), "--root", root}, exitRefused,
			CodeSelftestPolicy},
		{"policy too large", []string{"--policy", big, "--root", root}, exitRefused, CodeSelftestPolicy},
		{"no policy", []string{"--root", root}, exitUsage, ""},
		{"extra argument", []string{"--policy", good, "extra"}, exitUsage, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var out bytes.Buffer
			if exit := cmdSelftest(tc.args, &out); exit != tc.exit {
				t.Errorf("exit %d, want %d", exit, tc.exit)
			}
			if tc.code == "" {
				if out.Len() != 0 {
					t.Errorf("usage printed %q", out.String())
				}
				return
			}
			var got SelftestResult
			if err := decodeOne(out.Bytes(), &got, true); err != nil ||
				got != (SelftestResult{Code: tc.code, Protocol: Protocol, Revision: AgentRevision}) {
				t.Errorf("output %q (%v)", out.String(), err)
			}
		})
	}
}
