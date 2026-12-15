package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// armClock is the fixtures' time.
type armClock struct{ now time.Time }

func (c armClock) Now() time.Time                         { return c.now }
func (c armClock) After(d time.Duration) <-chan time.Time { return time.After(d) }

// armSystemd is Systemd for the arm's tests: it records each call, fails the one named, and notes whether the host
// lock was free when the recovery was queued.
type armSystemd struct {
	calls  []string
	fail   string
	lock   string
	ids    IDs
	closed int
}

func (s *armSystemd) record(call string) error {
	s.calls = append(s.calls, call)
	if call == s.fail {
		return refuse(CodeArmSystemd, "synthetic")
	}
	return nil
}

func (s *armSystemd) Reload(context.Context) error { return s.record("reload") }

func (s *armSystemd) Enable(_ context.Context, units []string) error {
	return s.record("enable " + strings.Join(units, " "))
}

func (s *armSystemd) Start(_ context.Context, unit string) error { return s.record("start " + unit) }

func (s *armSystemd) Queue(_ context.Context, unit string) error {
	lock, err := LockHost(s.lock, s.ids)
	if err != nil {
		return s.record("queue " + unit + " locked")
	}
	lock.Close()
	return s.record("queue " + unit)
}

func (s *armSystemd) ActiveState(context.Context, string) (string, error) { return "active", nil }

func (s *armSystemd) SubState(context.Context, string) (string, error) { return "running", nil }

func (s *armSystemd) Close() { s.closed++ }

// armSystemdCalls are the calls the systemd steps make.
var armSystemdCalls = map[string]string{
	StepReload:       "reload",
	StepEnable:       "enable " + PathUnit + " " + RecoverUnit,
	StepStartPath:    "start " + PathUnit,
	StepStartRecover: "queue " + RecoverUnit,
}

// armOwners records the owner each written file and directory was given (a test cannot chown).
type armOwners struct {
	mu     sync.Mutex
	owners map[string][2]int
}

func (o *armOwners) chown(file *os.File, uid, gid int) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	name := file.Name()
	if base := filepath.Base(name); strings.HasPrefix(base, ".") && strings.Contains(base, ".arm-") {
		name = filepath.Join(filepath.Dir(name), base[1:strings.LastIndex(base, ".arm-")])
	}
	o.owners[name] = [2]int{uid, gid}
	return nil
}

// testArmer arms host from image with a fake systemd and a writer that records owners.
func testArmer(t *testing.T, host *testHost, image testImage, systemd *armSystemd) (Armer, *armOwners) {
	owners := &armOwners{owners: map[string][2]int{}}
	socket := "/run/systemd/private"
	armer := Armer{
		Image: image.Dir, Host: host.Paths, IDs: host.IDs, Clock: armClock{now: armTestTime(t)}, Socket: socket,
		Scanner: tarScanner{CheckPolicy: CheckBundlePolicy}, write: fsWriter{chown: owners.chown},
		Dial: func(_ context.Context, dialled string) (Systemd, error) {
			if dialled != socket {
				return nil, refuse(CodeArmSystemd, "dial")
			}
			return systemd, nil
		},
	}
	return armer, owners
}

// snapshotTree is every entry under root: its type and mode, a file's digest, a link's target.
func snapshotTree(t *testing.T, root string) map[string]string {
	t.Helper()
	tree := map[string]string{}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		value := info.Mode().String()
		switch {
		case info.Mode().IsRegular():
			raw, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			sum := sha256.Sum256(raw)
			value += " " + hex.EncodeToString(sum[:])
		case info.Mode()&fs.ModeSymlink != 0:
			target, _ := os.Readlink(path)
			value += " " + target
		}
		rel, _ := filepath.Rel(root, path)
		tree[rel] = value
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return tree
}

// changedPaths are the entries added, removed or changed between two snapshots.
func changedPaths(before, after map[string]string) []string {
	var changed []string
	for path, value := range after {
		if before[path] != value {
			changed = append(changed, path)
		}
	}
	for path := range before {
		if _, ok := after[path]; !ok {
			changed = append(changed, path)
		}
	}
	slices.Sort(changed)
	return changed
}

func TestArmCases(t *testing.T) {
	var fixture armFixture
	fixtureJSON(t, "arm-cases.json", &fixture)
	for _, tc := range fixture.Cases {
		t.Run(tc.Name, func(t *testing.T) { runArmCase(t, fixture, tc) })
	}
}

// runArmCase arms one case's host as often as it says and checks the last run.
func runArmCase(t *testing.T, fixture armFixture, tc armCase) {
	spec := armHostSpecOf(t, fixture, tc.Host)
	contents, accepted, translate := hostFiles(spec, armMarkerFixture(t).Config)
	edit := imageEdit{}
	switch tc.ImageKind {
	case "", "production":
	case "drill":
		edit.files = map[string][]byte{imagePolicy: fixtureBytes(t, "policy-drill-test.json")}
	default:
		t.Fatalf("image_kind %s", tc.ImageKind)
	}
	image := buildTestImage(t, accepted, edit)
	if sequence := image.Sequence; sequence.Epoch != fixture.Image.Epoch ||
		sequence.Sequence != fixture.Image.Sequence || sequence.SourceSHA != fixture.Image.SourceSHA {
		t.Fatalf("the image is %+v, the fixture's %+v", sequence, fixture.Image)
	}
	host := writeTestHost(t, spec, contents, image)
	maps.Copy(host.Translate, translate)
	systemd := &armSystemd{lock: host.Paths.HostLock, ids: host.IDs}
	armer, owners := testArmer(t, host, image, systemd)
	before := snapshotTree(t, host.Paths.Root)
	var outcome ArmOutcome
	previous := before
	for run := range max(tc.Runs, 1) {
		systemd.calls = nil
		outcome = armer.Arm(context.Background())
		after := snapshotTree(t, host.Paths.Root)
		if run > 0 && !maps.Equal(previous, after) {
			t.Errorf("run %d changed %v", run+1, changedPaths(previous, after))
		}
		previous = after
	}
	checkArmOutcome(t, tc.Want, outcome, host)
	switch {
	case outcome.Report != nil:
		checkArmedHost(t, armedCheck{want: tc.Want, host: host, image: image, before: before, spec: spec})
		checkArmOwners(t, host, owners)
		checkSystemdCalls(t, outcome.Steps, systemd)
	case slices.Equal(tc.Want.Writes, []string{StepRefusal}):
		checkRefusedHost(t, tc.Want, host, before)
	default:
		if changed := changedPaths(before, snapshotTree(t, host.Paths.Root)); len(changed) > 0 {
			t.Errorf("a refused arm changed %v", changed)
		}
	}
}

// translated is the fixture's refused files with their digests translated to the test's content.
func translated(refused []RefusedFile, translate map[string]string) []RefusedFile {
	out := []RefusedFile{}
	for _, file := range refused {
		if digest, ok := translate[file.SHA256]; ok {
			file.SHA256 = digest
		}
		out = append(out, file)
	}
	return out
}

// checkArmOutcome compares the outcome's code, mode, steps, floor, refused and cleared with the case's.
func checkArmOutcome(t *testing.T, want armWant, outcome ArmOutcome, host *testHost) {
	t.Helper()
	if outcome.Code != want.Code || outcome.Mode != want.Mode || !slices.Equal(outcome.Steps, want.Writes) ||
		(want.Detail != "" && outcome.Detail != want.Detail) {
		t.Fatalf("got %s (%s) %s %q, want %s (%s) %s %q", outcome.Code, outcome.Detail, outcome.Mode, outcome.Steps,
			want.Code, want.Detail, want.Mode, want.Writes)
	}
	refused, cleared := []RefusedFile{}, []string{}
	if outcome.Refusal != nil {
		refused = outcome.Refusal.Refused
	}
	if outcome.Report != nil {
		cleared = outcome.Report.Cleared
	}
	if wantRefused := translated(want.Refused, host.Translate); !slices.Equal(refused, wantRefused) {
		t.Errorf("refused %v, want %v", refused, wantRefused)
	}
	if !slices.Equal(cleared, want.Cleared) {
		t.Errorf("cleared %q, want %q", cleared, want.Cleared)
	}
	switch report := outcome.Report; {
	case (report == nil) != (want.Floor == nil):
		t.Errorf("report %+v, want floor %+v", report, want.Floor)
	case report != nil && (report.FloorEpoch != want.Floor.Epoch || report.FloorSequence != want.Floor.Sequence):
		t.Errorf("floor %d/%d, want %+v", report.FloorEpoch, report.FloorSequence, want.Floor)
	}
}

// armSchemas are the schemas of the arm's status files.
var armSchemas = map[string]string{"arm.json": "arm.schema.json", "arm-refusal.json": "arm-refusal.schema.json"}

// sameKeys reports whether raw is a JSON object with exactly the keys of the fixture name; a status file must also be
// what its schema allows.
func sameKeys(t *testing.T, raw []byte, name string) bool {
	t.Helper()
	var got, want map[string]json.RawMessage
	if err := json.Unmarshal(raw, &got); err != nil {
		return false
	}
	fixtureJSON(t, name, &want)
	if schema, ok := armSchemas[name]; ok {
		checkSchema(t, schema, raw)
	}
	return slices.Equal(slices.Sorted(maps.Keys(got)), slices.Sorted(maps.Keys(want)))
}

// checkRefusedHost: only status/arm-refusal.json (and the directories it needs) changed, and it has the fixture's
// shape and the case's refusal.
func checkRefusedHost(t *testing.T, want armWant, host *testHost, before map[string]string) {
	t.Helper()
	allowed := map[string]bool{}
	for _, path := range []string{host.Paths.Control, host.Paths.StatusDir, host.Paths.ArmRefusal} {
		rel, _ := filepath.Rel(host.Paths.Root, path)
		allowed[rel] = true
	}
	changed := changedPaths(before, snapshotTree(t, host.Paths.Root))
	for _, path := range changed {
		if !allowed[path] {
			t.Errorf("a refused arm changed %s", path)
		}
	}
	raw, err := os.ReadFile(host.Paths.ArmRefusal)
	if err != nil || !sameKeys(t, raw, "arm-refusal.json") {
		t.Fatalf("arm-refusal.json %v: not the fixture's shape", err)
	}
	var refusal, fixture ArmRefusal
	fixtureJSON(t, "arm-refusal.json", &fixture)
	if err := decodeOne(raw, &refusal, true); err != nil {
		t.Fatal(err)
	}
	if refusal.Code != want.Code || refusal.Protocol != Protocol || refusal.Updated != fixture.Updated ||
		refusal.Sequence != fixture.Sequence || refusal.SourceSHA != fixture.SourceSHA ||
		!slices.Equal(refusal.Refused, translated(want.Refused, host.Translate)) {
		t.Errorf("arm-refusal.json %+v", refusal)
	}
}

// armedCheck is what checkArmedHost compares.
type armedCheck struct {
	want   armWant
	host   *testHost
	image  testImage
	before map[string]string
	spec   armHostSpec
}

// checkArmedHost checks an armed host's files: the marker, arm.json, armed.json, what was installed and agent.json.
func checkArmedHost(t *testing.T, c armedCheck) {
	t.Helper()
	paths := c.host.Paths
	if marker, err := os.ReadFile(paths.Marker); err != nil || string(marker) != Protocol+"\n" {
		t.Errorf("status/protocol %q %v", marker, err)
	}
	if _, err := os.Lstat(paths.ArmRefusal); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("arm-refusal.json left: %v", err)
	}
	checkArmReport(t, c)
	checkArmMarker(t, c)
	checkInstalled(t, c)
	if c.want.Mode == ArmModeRepair {
		checkRepairedState(t, c)
	}
}

// checkArmReport: status/arm.json has the fixture's shape, the case's floor and cleared lockouts, and for a first
// arm of the image's own floor exactly the fixture's content.
func checkArmReport(t *testing.T, c armedCheck) {
	t.Helper()
	raw, err := os.ReadFile(c.host.Paths.ArmReport)
	if err != nil || !sameKeys(t, raw, "arm.json") {
		t.Fatalf("arm.json %v: not the fixture's shape", err)
	}
	var report, fixture ArmReport
	fixtureJSON(t, "arm.json", &fixture)
	if err := decodeOne(raw, &report, true); err != nil {
		t.Fatal(err)
	}
	if report.FloorEpoch != c.want.Floor.Epoch || report.FloorSequence != c.want.Floor.Sequence ||
		report.Mode != c.want.Mode || !slices.Equal(report.Cleared, c.want.Cleared) || report.Updated != fixture.Updated {
		t.Errorf("arm.json %+v", report)
	}
	if fixture.Mode == report.Mode && fixture.FloorSequence == report.FloorSequence && len(report.Cleared) == 0 &&
		!bytes.Equal(raw, Encode(fixture)) {
		t.Errorf("arm.json %s, want the fixture's %s", raw, Encode(fixture))
	}
}

// checkArmMarker: armed.json records the image, the case's floor, and the baseline the first arm saw.
func checkArmMarker(t *testing.T, c armedCheck) {
	t.Helper()
	marker, err := LoadArmMarker(c.host.Paths, c.host.IDs)
	if err != nil {
		t.Fatalf("armed.json: %v", err)
	}
	fixture := armMarkerFixture(t)
	sequence := c.image.Sequence
	if marker.FloorEpoch != c.want.Floor.Epoch || marker.FloorSequence != c.want.Floor.Sequence ||
		marker.Mode != c.want.Mode || marker.Epoch != sequence.Epoch || marker.Sequence != sequence.Sequence ||
		marker.SourceSHA != sequence.SourceSHA || marker.Config != fixture.Config ||
		marker.InstallSourceSHA != fixture.InstallSourceSHA || !slices.Equal(marker.Unverified, fixture.Unverified) {
		t.Errorf("armed.json %+v", marker)
	}
	baseline := fixture.Baseline
	if c.want.Mode == ArmModeFirst {
		baseline = map[string]string{}
		for category, content := range c.host.Contents {
			baseline[category] = armDigest(content)
		}
	}
	if !maps.Equal(marker.Baseline, baseline) {
		t.Errorf("baseline %v, want %v", marker.Baseline, baseline)
	}
}

// checkInstalled: the image's agent, policy, units and installed.json when the arm installed them, else the host's
// left as they were.
func checkInstalled(t *testing.T, c armedCheck) {
	t.Helper()
	paths := c.host.Paths
	files := map[string]string{paths.AgentBinary: imageAgent, paths.AgentPolicy: imagePolicy}
	for unit, rel := range imageUnits {
		files[filepath.Join(paths.SystemdDir, unit)] = rel
	}
	after := snapshotTree(t, paths.Root)
	if !slices.Contains(c.want.Writes, StepAgent) {
		for path := range files {
			rel, _ := filepath.Rel(paths.Root, path)
			if after[rel] != c.before[rel] {
				t.Errorf("%s replaced although a higher sequence installed it", rel)
			}
		}
		return
	}
	for path, rel := range files {
		if raw, err := os.ReadFile(path); err != nil || !bytes.Equal(raw, c.image.Bodies[rel]) {
			t.Errorf("%s is not the image's %s: %v", path, rel, err)
		}
	}
	installed, err := LoadInstalled(paths, c.host.IDs)
	if err != nil || installed.Epoch != c.image.Sequence.Epoch || installed.Sequence != c.image.Sequence.Sequence ||
		installed.Files["agent"] != armDigest(c.image.Bodies[imageAgent]) || !sameKeys(t, Encode(installed),
		"installed.json") {
		t.Errorf("installed.json %+v %v", installed, err)
	}
}

// checkRepairedState: agent.json after a repair has no budgets, keeps its floor (or takes the converge marker's when
// rebuilt), and has the lockouts an arm clears cleared, with what each needs to go on: with STATE, a pending run the
// recovery can roll back once.
func checkRepairedState(t *testing.T, c armedCheck) {
	t.Helper()
	state, err := LoadState(c.host.Paths, c.host.IDs)
	if err != nil {
		t.Fatalf("agent.json: %v", err)
	}
	lockout := c.spec.Lockout
	if slices.Contains(c.want.Cleared, lockout) {
		lockout = ""
	}
	if len(state.Budgets) != 0 || state.Lockout != lockout {
		t.Errorf("budgets %v, lockout %q, want %q", state.Budgets, state.Lockout, lockout)
	}
	wantFloor := c.spec.Floors.Agent
	if c.spec.AgentState == "invalid" {
		wantFloor = c.spec.Floors.ConvergeMarker
	}
	if wantFloor != nil && (state.Floor.Epoch != wantFloor.Epoch || state.Floor.Sequence != wantFloor.Sequence) {
		t.Errorf("agent floor %+v, want %+v", state.Floor, wantFloor)
	}
	switch {
	case lockout != "" || !c.spec.ConvergeState: // nothing for the recovery to roll back
	case state.Pending == nil || state.Pending.RollbackTried:
		t.Errorf("pending %+v: no rollback left", state.Pending)
	case c.spec.Lockout != CodeRollbackIncomplete: // no retained stage of the agent's: the image's bundle is staged
		if state.Pending.Stage != "arm-4242" || RehashStage(c.host.Paths, state.Pending.Stage,
			state.Pending.ManifestSHA256) != nil {
			t.Errorf("pending %+v: the image is not staged", state.Pending)
		}
	}
}

// checkArmOwners: root's records are root's, the daemon reads status/, the request directory is the daemon's.
func checkArmOwners(t *testing.T, host *testHost, owners *armOwners) {
	t.Helper()
	ids := host.IDs
	root, daemon := [2]int{ids.Root, ids.RootGroup}, [2]int{ids.Root, ids.DaemonGroup}
	want := map[string][2]int{
		host.Paths.Armed: root, host.Paths.ArmReport: daemon, host.Paths.Marker: daemon,
		host.Paths.RequestDir: {ids.Daemon, ids.DaemonGroup}, host.Paths.StatusDir: daemon,
	}
	for path, owner := range want {
		if got, ok := owners.owners[path]; !ok || got != owner {
			t.Errorf("%s owned %v, want %v", path, got, owner)
		}
	}
	modes := map[string]os.FileMode{
		host.Paths.Armed: 0o600, host.Paths.ArmReport: 0o644, host.Paths.Marker: 0o644, host.Paths.HostLock: 0o644,
		host.Paths.StateDir: 0o700 | os.ModeDir, host.Paths.StatusDir: 0o750 | os.ModeDir,
		host.Paths.RequestDir: 0o700 | os.ModeDir, host.Paths.Control: 0o755 | os.ModeDir,
	}
	for path, mode := range modes {
		if info, err := os.Lstat(path); err != nil || info.Mode() != mode {
			t.Errorf("%s mode %v, want %v (%v)", path, info.Mode(), mode, err)
		}
	}
}

// checkSystemdCalls: one call per systemd step, in order, the recovery queued with the host lock free, and the
// session closed.
func checkSystemdCalls(t *testing.T, steps []string, systemd *armSystemd) {
	t.Helper()
	var want []string
	for _, step := range steps {
		if call, ok := armSystemdCalls[step]; ok {
			want = append(want, call)
		}
	}
	if !slices.Equal(systemd.calls, want) || systemd.closed == 0 {
		t.Errorf("systemd calls %q (closed %d), want %q", systemd.calls, systemd.closed, want)
	}
}

func TestArmFloor(t *testing.T) {
	point := func(epoch, sequence int64) *Point { return &Point{Epoch: epoch, Sequence: sequence} }
	image := *point(1, 4242)
	cases := []struct {
		name                 string
		agent, armed, marker *Point
		want                 Point
	}{
		{"the image alone", nil, nil, nil, image},
		{"every record lower", point(1, 4000), point(1, 4100), point(1, 4241), image},
		{"the agent's", point(1, 4300), point(1, 4242), nil, *point(1, 4300)},
		{"the arm marker's epoch", point(1, 9999), point(2, 7), nil, *point(2, 7)},
		{"the converge marker's", point(1, 4242), point(1, 4242), point(1, 4250), *point(1, 4250)},
		{"a zero record", point(0, 0), nil, nil, image},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := ArmFloor(image, tc.agent, tc.armed, tc.marker)
			if got.Epoch != tc.want.Epoch || got.Sequence != tc.want.Sequence {
				t.Errorf("floor %+v, want %+v", got, tc.want)
			}
			if Less(got.Epoch, got.Sequence, image.Epoch, image.Sequence) {
				t.Errorf("floor %+v below the image's", got)
			}
		})
	}
}

// failingWriter fails the write of one path.
type failingWriter struct {
	fsWriter
	path string
}

var errSyntheticWrite = errors.New("synthetic write failure")

func (w failingWriter) File(path string, data []byte, mode os.FileMode, uid, gid int) error {
	if path == w.path {
		return errSyntheticWrite
	}
	return w.fsWriter.File(path, data, mode, uid, gid)
}

func TestArmFailures(t *testing.T) {
	var fixture armFixture
	fixtureJSON(t, "arm-cases.json", &fixture)
	firstSteps := []string{StepDirectories, StepLock, StepAgent, StepPolicy, StepUnits, StepInstalled, StepArmed}
	cases := []struct {
		name   string
		host   string
		change func(a *Armer, s *armSystemd, h *testHost)
		want   want
		steps  []string
	}{
		{"systemd unreachable", `{}`, func(a *Armer, _ *armSystemd, _ *testHost) {
			a.Dial = func(context.Context, string) (Systemd, error) { return nil, refuse(CodeArmSystemd, "dial") }
		}, want{Code: CodeArmSystemd, Detail: StepReload}, firstSteps},
		{"start fails", `{}`, func(_ *Armer, s *armSystemd, _ *testHost) { s.fail = "start " + PathUnit },
			want{Code: CodeArmSystemd, Detail: StepStartPath}, append(slices.Clone(firstSteps), StepReload, StepEnable)},
		{"report write fails", `{}`, func(a *Armer, _ *armSystemd, h *testHost) {
			a.write = failingWriter{fsWriter: a.write.(fsWriter), path: h.Paths.ArmReport}
		}, want{Code: CodeArmWriteFailed, Detail: StepReport},
			append(slices.Clone(firstSteps), StepReload, StepEnable, StepStartPath)},
		{"refusal write fails", `{"os":"ubuntu-22.04"}`, func(a *Armer, _ *armSystemd, h *testHost) {
			a.write = failingWriter{fsWriter: a.write.(fsWriter), path: h.Paths.ArmRefusal}
		}, want{Code: CodeArmWriteFailed, Detail: StepRefusal}, []string{}},
		{"image missing", `{}`, func(a *Armer, _ *armSystemd, _ *testHost) { a.Image += "-missing" },
			want{Code: CodeArmBundleInvalid, Detail: DetailManifestMissing}, []string{}},
		{"armed host without armed.json", `{"marker":"present"}`, func(_ *Armer, _ *armSystemd, h *testHost) {
			os.Remove(h.Paths.Armed)
		}, want{Code: CodeArmHostStateInvalid, Detail: "armed"}, []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			spec := armHostSpecOf(t, fixture, json.RawMessage(tc.host))
			contents, accepted, _ := hostFiles(spec, armMarkerFixture(t).Config)
			image := buildTestImage(t, accepted, imageEdit{})
			host := writeTestHost(t, spec, contents, image)
			systemd := &armSystemd{lock: host.Paths.HostLock, ids: host.IDs}
			armer, _ := testArmer(t, host, image, systemd)
			tc.change(&armer, systemd, host)
			outcome := armer.Arm(context.Background())
			if got := (want{Code: outcome.Code, Detail: outcome.Detail}); got != tc.want ||
				!slices.Equal(outcome.Steps, tc.steps) {
				t.Errorf("got %+v %q, want %+v %q", got, outcome.Steps, tc.want, tc.steps)
			}
			if outcome.Report != nil {
				t.Errorf("a failed arm reported %+v", outcome.Report)
			}
		})
	}
}

func TestCmdArmUsage(t *testing.T) {
	cases := [][]string{
		{},
		{"--bundle", "bundle", "--host-root", "/host", "--systemd", "/run/systemd/private"},
		{"--bundle", "/bundle", "--host-root", "/host", "--systemd", "/run/systemd/private", "extra"},
		{"--bundle", "/bundle", "--host-root", "/host", "--systemd", "/run/systemd/private;x"},
		{"--bundle", "/bundle", "--host-root", "/host", "--systemd", "/run/systemd/private", "--other"},
	}
	for _, args := range cases {
		var out bytes.Buffer
		if code := cmdArm(context.Background(), args, &out, os.Getenv); code != exitUsage || out.Len() != 0 {
			t.Errorf("%q: exit %d, output %q", args, code, out.String())
		}
	}
}

func TestArmExit(t *testing.T) {
	cases := map[string]int{
		CodeArmed: exitOK, CodeRearmed: exitOK, CodeArmHostBusy: exitRetryable, CodeArmSystemd: exitRetryable,
		CodeArmBaselineUnknown: exitRefused, CodeArmWriteFailed: exitRefused, CodeArmHostLockInvalid: exitRefused,
	}
	for code, exit := range cases {
		if got := armExit(code); got != exit {
			t.Errorf("%s: exit %d, want %d", code, got, exit)
		}
	}
}
