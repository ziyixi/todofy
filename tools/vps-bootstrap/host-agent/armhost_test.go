package main

import (
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The arm's test hosts and images: everything is synthetic. A fixture digest has no content behind it, so a test
// writes its own content for each file the fixture names and translates the fixture's digests to that content's.

// armFixture is fixtures/arm-cases.json.
type armFixture struct {
	Image      Point                     `json:"image"`
	Categories map[string]armCategoryRow `json:"categories"`
	Host       json.RawMessage           `json:"host"`
	Cases      []armCase                 `json:"cases"`
}

type armCategoryRow struct {
	Path         string `json:"path"`
	Required     bool   `json:"required"`
	DigestPublic bool   `json:"digest_public"`
}

type armCase struct {
	Name      string          `json:"name"`
	ImageKind string          `json:"image_kind"`
	Host      json.RawMessage `json:"host"`
	Runs      int             `json:"runs"`
	Want      armWant         `json:"want"`
}

type armWant struct {
	Code    string        `json:"code"`
	Detail  string        `json:"detail"`
	Mode    string        `json:"mode"`
	Writes  []string      `json:"writes"`
	Floor   *Point        `json:"floor"`
	Refused []RefusedFile `json:"refused"`
	Cleared []string      `json:"cleared"`
}

// armHostSpec is one host as arm-cases.json describes it.
type armHostSpec struct {
	Marker           string            `json:"marker"`
	Lock             string            `json:"lock"`
	OS               string            `json:"os"`
	NodeName         string            `json:"node_name"`
	CompletionMarker string            `json:"completion_marker"`
	BootstrapState   string            `json:"bootstrap_state"`
	ConvergeState    bool              `json:"converge_state"`
	Config           string            `json:"config"`
	Files            map[string]string `json:"files"`
	Agent            string            `json:"agent"`
	AgentState       string            `json:"agent_state"`
	Lockout          string            `json:"lockout"`
	BudgetsSpent     bool              `json:"budgets_spent"`
	Policy           string            `json:"policy"`
	Floors           struct {
		Agent          *Point `json:"agent"`
		Armed          *Point `json:"armed"`
		ConvergeMarker *Point `json:"converge_marker"`
	} `json:"floors"`
}

// armHostSpecOf is the fixture's host with one case's overrides (files per category).
func armHostSpecOf(t *testing.T, fixture armFixture, override json.RawMessage) armHostSpec {
	t.Helper()
	var spec armHostSpec
	if err := json.Unmarshal(fixture.Host, &spec); err != nil {
		t.Fatal(err)
	}
	if len(override) > 0 {
		if err := json.Unmarshal(override, &spec); err != nil { // a map decodes into the existing one, key by key
			t.Fatal(err)
		}
	}
	return spec
}

// armTestTime is the fixtures' "updated".
func armTestTime(t *testing.T) time.Time {
	t.Helper()
	var report ArmReport
	fixtureJSON(t, "arm.json", &report)
	now, err := time.Parse(time.RFC3339, report.Updated)
	if err != nil {
		t.Fatal(err)
	}
	return now
}

// armMarkerFixture is fixtures/armed.json: the configuration, commits and baseline a synthetic armed host records.
func armMarkerFixture(t *testing.T) ArmMarker {
	t.Helper()
	var marker ArmMarker
	fixtureJSON(t, "armed.json", &marker)
	return marker
}

// writeArmFile writes one test file with its parents and exactly mode.
func writeArmFile(t *testing.T, path string, data []byte, mode os.FileMode) {
	t.Helper()
	mkdirArm(t, filepath.Dir(path))
	if err := os.WriteFile(path, data, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

func mkdirArm(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o755); err != nil {
		t.Fatal(err)
	}
}

// testImage is an image built for a test: its bundle/ directory and what the arm installs from it.
type testImage struct {
	Dir      string
	Bodies   map[string][]byte // path below bundle/ → content
	Config   ArmConfig
	Sequence Sequence
}

// imageEdit changes a test image: files set (nil removes) before the manifest, manifest keys set, and a change after
// the manifest is written.
type imageEdit struct {
	files    map[string][]byte
	manifest map[string]any
	after    func(t *testing.T, dir string)
}

// buildTestImage writes tar-cases.json's base entries as an image's bundle/, with arm-baseline.json (the fixture's,
// plus the digests accepted adds) and a manifest whose profile is armed.json's configuration.
func buildTestImage(t *testing.T, accepted map[string][]string, edit imageEdit) testImage {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "bundle")
	image := testImage{Dir: dir, Bodies: map[string][]byte{}, Config: armMarkerFixture(t).Config}
	modes := writeBaseEntries(t, dir, image.Bodies)
	var baseline ArmBaseline
	fixtureJSON(t, "arm-baseline.json", &baseline)
	for category, digests := range accepted {
		baseline.Accepted[category] = append(baseline.Accepted[category], digests...)
	}
	image.Bodies[imageBaseline] = Encode(baseline)
	maps.Copy(image.Bodies, edit.files)
	files := map[string]string{}
	for rel, body := range image.Bodies {
		if body == nil {
			delete(image.Bodies, rel)
			continue
		}
		mode := modes[rel]
		if mode == 0 {
			mode = 0o644
		}
		writeArmFile(t, filepath.Join(dir, filepath.FromSlash(rel)), body, mode)
		files[rel] = armDigest(body)
	}
	fixtureJSON(t, "sequence.json", &image.Sequence)
	manifest := map[string]any{
		"files": files, "images": map[string]any{}, "schema_version": 1, "source_sha": image.Sequence.SourceSHA,
		"profile": map[string]string{
			"namespace": image.Config.Namespace, "observer_node_key": image.Config.NodeKey,
			"state_root": image.Config.StateRoot,
		},
	}
	maps.Copy(manifest, edit.manifest)
	raw, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	writeArmFile(t, filepath.Join(dir, imageManifest), raw, 0o644)
	if edit.after != nil {
		edit.after(t, dir)
	}
	return image
}

// writeBaseEntries makes tar-cases.json's base directories under dir, puts its files' bodies in bodies and gives
// each file's mode.
func writeBaseEntries(t *testing.T, dir string, bodies map[string][]byte) map[string]os.FileMode {
	t.Helper()
	var tarCases struct {
		BaseEntries []struct {
			Name string `json:"name"`
			Type string `json:"type"`
			Mode int    `json:"mode"`
			Body string `json:"body"`
		} `json:"base_entries"`
	}
	fixtureJSON(t, "tar-cases.json", &tarCases)
	modes := map[string]os.FileMode{}
	for _, entry := range tarCases.BaseEntries {
		rel := strings.TrimPrefix(entry.Name, BundlePrefix)
		switch entry.Type {
		case "dir":
			mkdirArm(t, filepath.Join(dir, filepath.FromSlash(rel)))
		case "file":
			bodies[rel] = []byte(entry.Body)
			modes[rel] = os.FileMode(entry.Mode)
		default:
			t.Fatalf("base entry type %s", entry.Type)
		}
	}
	return modes
}

// testHost is a host written for a test.
type testHost struct {
	Paths     Paths
	IDs       IDs
	Contents  map[string][]byte // category → the content written there
	Translate map[string]string // fixture digest → the digest of the content written for it
	Agent     []byte
	Installed *Installed
}

// hostFiles is what a host spec puts at each category path, the digests its image must accept, and the fixture
// digests translated.
func hostFiles(spec armHostSpec, config ArmConfig) (map[string][]byte, map[string][]string, map[string]string) {
	contents, accepted, translate := map[string][]byte{}, map[string][]string{}, map[string]string{}
	node := config.NodeKey
	if spec.NodeName == "mismatch" {
		node = "node-other"
	}
	for category, state := range spec.Files {
		label := "synthetic " + state + " " + category + "\n"
		content := []byte(label)
		if category == CategoryK3sConfig {
			content, _ = json.Marshal(map[string]string{"node-name": node, "synthetic": label})
		}
		switch state {
		case "absent":
			continue
		case "accepted":
			accepted[category] = append(accepted[category], armDigest(content))
		default:
			translate[state] = armDigest(content)
		}
		contents[category] = content
	}
	return contents, accepted, translate
}

// writeTestHost writes spec's host under a new root for image.
func writeTestHost(t *testing.T, spec armHostSpec, contents map[string][]byte, image testImage) *testHost {
	t.Helper()
	paths := PathsUnder(t.TempDir())
	host := &testHost{Paths: paths, IDs: testIDs(), Contents: contents, Translate: map[string]string{}}
	for _, dir := range []string{
		"var/lib/personal-cloud", "usr/local/libexec/personal-cloud", "usr/local/bin", "usr/lib", "etc/rancher/k3s",
		"etc/systemd/system", "etc/apparmor.d",
	} {
		mkdirArm(t, filepath.Join(paths.Root, dir))
	}
	categoryPaths := ArmCategoryPaths(paths)
	for category, content := range contents {
		writeArmFile(t, categoryPaths[category], content, 0o644)
	}
	host.writeSystem(t, spec, image)
	host.writeAgent(t, spec, image)
	host.writePolicy(t, spec.Policy, image)
	host.writeRecords(t, spec, image)
	host.writeLock(t, spec.Lock)
	return host
}

// writeSystem writes what the host shows: its release, node, install records, namespace and STATE.
func (h *testHost) writeSystem(t *testing.T, spec armHostSpec, image testImage) {
	t.Helper()
	id, version, _ := strings.Cut(spec.OS, "-")
	writeArmFile(t, filepath.Join(h.Paths.Root, "usr/lib/os-release"),
		[]byte("NAME=\"Synthetic\"\nID="+id+"\nVERSION_ID=\""+version+"\"\n"), 0o644)
	replaceWithLink(t, h.Paths.OSRelease, "../usr/lib/os-release")
	completion, _ := json.Marshal(map[string]any{
		"bundle_sha256": armDigest([]byte("synthetic install")), "schema_version": 1,
	})
	switch spec.CompletionMarker {
	case "valid":
		writeArmFile(t, h.Paths.Completion, completion, 0o600)
	case "invalid":
		writeArmFile(t, h.Paths.Completion, completion, 0o644)
	}
	bootstrap := map[string]any{"schema_version": 1, "source_sha": armMarkerFixture(t).InstallSourceSHA}
	if spec.BootstrapState == "invalid" {
		bootstrap["schema_version"] = 2
	}
	raw, _ := json.Marshal(bootstrap)
	writeArmFile(t, filepath.Join(h.Paths.Root, image.Config.StateRoot, ".bootstrap-state.json"), raw, 0o600)
	namespace := image.Config.Namespace
	if spec.Config == "mismatch" {
		namespace = "other"
	}
	for _, pod := range []string{namespace + "_platform-runtime-5d8f7c9b6-x2x7q_0000", "kube-system_coredns-1_0000"} {
		mkdirArm(t, filepath.Join(h.Paths.Root, "var/log/pods", pod))
	}
	if spec.ConvergeState {
		mkdirArm(t, h.Paths.ConvergeState)
	}
}

// writeAgent puts the spec's agent in place, with installed.json when it names one or the host is armed.
func (h *testHost) writeAgent(t *testing.T, spec armHostSpec, image testImage) {
	t.Helper()
	point := Point{Epoch: image.Sequence.Epoch, Sequence: image.Sequence.Sequence}
	switch kind, digest, _ := strings.Cut(spec.Agent, ":"); kind {
	case "absent":
		return
	case "same":
		h.Agent = image.Bodies[imageAgent]
	case "lower", "higher":
		h.Agent = []byte("synthetic " + kind + " agent\n")
		point.Sequence--
		if kind == "higher" {
			point.Sequence += 2
		}
	case "unknown":
		h.Agent = []byte("synthetic unknown agent " + digest + "\n")
		h.Translate[digest] = armDigest(h.Agent)
	default:
		t.Fatalf("agent %s", spec.Agent)
	}
	writeArmFile(t, h.Paths.AgentBinary, h.Agent, 0o755)
	if strings.HasPrefix(spec.Agent, "unknown") || (spec.Agent == "same" && spec.Marker != "present") {
		return
	}
	installed := Installed{
		Epoch: point.Epoch, Protocol: Protocol, Sequence: point.Sequence, SourceSHA: image.Sequence.SourceSHA,
		Files: map[string]string{
			"agent": armDigest(h.Agent), "policy": armDigest(image.Bodies[imagePolicy]),
			"path_unit":    armDigest(image.Bodies[imageUnits[PathUnit]]),
			"recover_unit": armDigest(image.Bodies[imageUnits[RecoverUnit]]),
			"service_unit": armDigest(image.Bodies[imageUnits[ServiceUnit]]),
		},
	}
	h.Installed = &installed
	h.mkdirLayout(t)
	writeArmFile(t, h.Paths.Installed, Encode(installed), 0o600)
}

// writePolicy installs the trust policy the spec names, relative to the image's: absent, the image's bytes, a valid
// policy of the other kind, the image's kind at a higher epoch, or one that does not parse.
func (h *testHost) writePolicy(t *testing.T, kind string, image testImage) {
	t.Helper()
	own := image.Bodies[imagePolicy]
	var body []byte
	switch kind {
	case "", "absent":
		return
	case "image":
		body = own
	case "other_kind":
		body = fixtureBytes(t, "policy-drill-test.json")
		if policy, err := ParsePolicy(own); err != nil || policy.Kind == "drill" {
			body = fixtureBytes(t, "policy-production-test.json")
		}
	case "higher_epoch":
		var fields map[string]any
		if err := json.Unmarshal(own, &fields); err != nil {
			t.Fatal(err)
		}
		fields["epoch"] = 2
		body, _ = json.Marshal(fields)
	case "invalid":
		body = []byte("{}")
	default:
		t.Fatalf("policy %s", kind)
	}
	writeArmFile(t, h.Paths.AgentPolicy, body, 0o644)
}

// mkdirLayout creates the host-converge directories as an armed host has them (owners aside).
func (h *testHost) mkdirLayout(t *testing.T) {
	t.Helper()
	for _, spec := range h.Paths.Layout(h.IDs) {
		mkdirArm(t, spec.Path)
		if err := os.Chmod(spec.Path, os.FileMode(spec.Mode)); err != nil {
			t.Fatal(err)
		}
	}
}

// writeRecords writes the marker, armed.json, agent.json and the converge marker.
func (h *testHost) writeRecords(t *testing.T, spec armHostSpec, image testImage) {
	t.Helper()
	switch spec.Marker {
	case "present":
		h.mkdirLayout(t)
		writeArmFile(t, h.Paths.Marker, []byte(Protocol+"\n"), 0o644)
	case "invalid":
		h.mkdirLayout(t)
		writeArmFile(t, h.Paths.Marker, []byte("host-converge-v0\n"), 0o644)
	}
	if armed := spec.Floors.Armed; armed != nil || spec.Marker == "present" {
		marker := armMarkerFixture(t)
		if armed != nil {
			marker.FloorEpoch, marker.FloorSequence = armed.Epoch, armed.Sequence
		}
		h.mkdirLayout(t)
		writeArmFile(t, h.Paths.Armed, Encode(marker), 0o600)
	}
	switch spec.AgentState {
	case "valid":
		h.mkdirLayout(t)
		writeArmFile(t, h.Paths.AgentState, Encode(testAgentState(spec, image)), 0o600)
	case "invalid":
		h.mkdirLayout(t)
		writeArmFile(t, h.Paths.AgentState, []byte("{"), 0o600)
	}
	if marker := spec.Floors.ConvergeMarker; marker != nil {
		raw, _ := json.Marshal(map[string]any{
			"epoch": marker.Epoch, "k3s": armDigest([]byte("synthetic k3s")), "sequence": marker.Sequence,
			"source_sha": image.Sequence.SourceSHA,
		})
		writeArmFile(t, h.Paths.ConvergeMark, raw, 0o600)
	}
}

// testAgentState is a valid agent.json for spec: its floor, its lockout with the pending run that goes with it, and
// spent budgets.
func testAgentState(spec armHostSpec, image testImage) AgentState {
	state := NewAgentState()
	if floor := spec.Floors.Agent; floor != nil {
		state.Floor = Floor{Epoch: floor.Epoch, Sequence: floor.Sequence, SourceSHA: image.Sequence.SourceSHA}
	}
	state.Lockout = spec.Lockout
	if spec.Lockout == CodeRollbackIncomplete || spec.Lockout == CodeStageMissing {
		state.Pending = &PendingRun{
			Audience: "synthetic-audience", Epoch: image.Sequence.Epoch, RequestID: "synthetic-request",
			RollbackTried: true, Sequence: image.Sequence.Sequence + 1, SourceSHA: image.Sequence.SourceSHA,
			Stage: "0b7e2f6a-1c3d-4e5f-8a9b-0c1d2e3f4a5b", Started: "2026-12-14T00:00:00Z",
		}
	}
	if spec.BudgetsSpent {
		state.Budgets = []Budget{{Epoch: image.Sequence.Epoch, Health: 2, Sequence: image.Sequence.Sequence}}
	}
	return state
}

// writeLock makes the host lock free, held (by the test), absent or a link.
func (h *testHost) writeLock(t *testing.T, state string) {
	t.Helper()
	switch state {
	case "free", "held":
		writeArmFile(t, h.Paths.HostLock, nil, 0o644)
	case "invalid":
		writeArmFile(t, h.Paths.HostLock+".target", nil, 0o644)
		replaceWithLink(t, h.Paths.HostLock, filepath.Base(h.Paths.HostLock)+".target")
	}
	if state == "held" {
		lock, err := LockHost(h.Paths.HostLock, h.IDs)
		if err != nil {
			t.Fatalf("hold the lock: %v", err)
		}
		t.Cleanup(func() { lock.Close() })
	}
}

func replaceWithLink(t *testing.T, path, target string) {
	t.Helper()
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if err := os.Symlink(target, path); err != nil {
		t.Fatal(err)
	}
}

func TestArmCategoryPaths(t *testing.T) {
	var fixture armFixture
	fixtureJSON(t, "arm-cases.json", &fixture)
	root := t.TempDir()
	got := ArmCategoryPaths(PathsUnder(root))
	if len(got) != len(fixture.Categories) || len(armCategories) != len(fixture.Categories) {
		t.Fatalf("%d categories, %d rules, fixture %d", len(got), len(armCategories), len(fixture.Categories))
	}
	for category, row := range fixture.Categories {
		if got[category] != filepath.Join(root, row.Path) {
			t.Errorf("%s at %s, want %s", category, got[category], row.Path)
		}
		rule := armCategories[category]
		if rule.Required != row.Required || rule.Public != row.DigestPublic {
			t.Errorf("%s rule %+v, fixture %+v", category, rule, row)
		}
	}
}

func TestReadArmImage(t *testing.T) {
	invalid := func(detail string) want { return want{Code: CodeArmBundleInvalid, Detail: detail} }
	file := func(rel string, body []byte) imageEdit { return imageEdit{files: map[string][]byte{rel: body}} }
	after := func(rel, link string) imageEdit {
		return imageEdit{after: func(t *testing.T, dir string) {
			if link != "" {
				replaceWithLink(t, filepath.Join(dir, rel), link)
				return
			}
			writeArmFile(t, filepath.Join(dir, filepath.FromSlash(rel)), []byte("changed\n"), 0o644)
		}}
	}
	cases := []struct {
		name string
		edit imageEdit
		want want
	}{
		{"good", imageEdit{}, want{}},
		{"no baseline", file(imageBaseline, nil), invalid("arm_baseline")},
		{"baseline of another category", file(imageBaseline,
			[]byte(`{"accepted":{"other":[]},"protocol":"host-converge-v1","schema_version":1}`)), invalid("arm_baseline")},
		{"sequence", file(imageSequence, []byte("{}")), invalid(DetailSequenceInvalid)},
		{"policy", file(imagePolicy, []byte("{}")), invalid(DetailPolicyInvalid)},
		{"no profile", imageEdit{manifest: map[string]any{"profile": map[string]any{}}}, invalid(DetailManifestInvalid)},
		{"another commit", imageEdit{manifest: map[string]any{"source_sha": strings.Repeat("0", 40)}},
			invalid("manifest_source_sha")},
		{"no agent", file(imageAgent, nil), invalid(DetailComponentMissing)},
		{"unlisted file", after("extra.txt", ""), invalid(DetailEntryUnlisted)},
		{"changed file", after(imageUnits[PathUnit], ""), invalid(DetailEntryDigest)},
		{"link", after("link.json", "runtime.json"), invalid(DetailEntryType)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			image := buildTestImage(t, nil, tc.edit)
			got, err := ReadArmImage(image.Dir)
			if errorCode(err) != tc.want {
				t.Fatalf("got %+v, want %+v", errorCode(err), tc.want)
			}
			if err == nil {
				checkArmImage(t, image, got)
			}
		})
	}
}

// checkArmImage compares what ReadArmImage read with what the test wrote.
func checkArmImage(t *testing.T, image testImage, got ArmImage) {
	t.Helper()
	sequence := image.Sequence
	if got.Epoch != sequence.Epoch || got.Sequence != sequence.Sequence || got.SourceSHA != sequence.SourceSHA {
		t.Errorf("point %d/%d/%s", got.Epoch, got.Sequence, got.SourceSHA)
	}
	if got.Config != image.Config || got.Agent != armDigest(image.Bodies[imageAgent]) ||
		got.PolicySHA256 != armDigest(image.Bodies[imagePolicy]) {
		t.Errorf("config %+v, agent %s, policy %s", got.Config, got.Agent, got.PolicySHA256)
	}
	for unit, rel := range imageUnits {
		if got.Units[unit] != armDigest(image.Bodies[rel]) {
			t.Errorf("unit %s digest %s", unit, got.Units[unit])
		}
	}
	var baseline ArmBaseline
	fixtureJSON(t, "arm-baseline.json", &baseline)
	if !maps.EqualFunc(got.Baseline.Accepted, baseline.Accepted, slices.Equal) {
		t.Errorf("baseline %v", got.Baseline.Accepted)
	}
	policy, err := ParsePolicy(image.Bodies[imagePolicy])
	if err != nil || got.Policy.RepositoryID != policy.RepositoryID || got.Intent.RepositoryID != policy.RepositoryID {
		t.Errorf("policy %v, repository %s", err, got.Intent.RepositoryID)
	}
	again, err := ReadArmImage(image.Dir)
	if err != nil || again.Intent != got.Intent || got.Intent.BundleBytes <= 0 {
		t.Errorf("a second read gave %+v (%v), the first %+v", again.Intent, err, got.Intent)
	}
	if got.Bundle.ManifestSHA256 != got.ManifestSHA256 || got.Bundle.Target == "" {
		t.Errorf("bundle manifest %s, target %q", got.Bundle.ManifestSHA256, got.Bundle.Target)
	}
}

func TestReadHostFacts(t *testing.T) {
	var fixture armFixture
	fixtureJSON(t, "arm-cases.json", &fixture)
	for _, tc := range hostFactCases() {
		t.Run(tc.name, func(t *testing.T) {
			spec := armHostSpecOf(t, fixture, nil)
			contents, accepted, _ := hostFiles(spec, armMarkerFixture(t).Config)
			image := buildTestImage(t, accepted, imageEdit{})
			host := writeTestHost(t, spec, contents, image)
			if tc.edit != nil {
				tc.edit(t, host)
			}
			facts, err := ReadHostFacts(host.Paths, host.IDs, image.Config.StateRoot)
			if errorCode(err) != tc.want {
				t.Fatalf("got %+v, want %+v", errorCode(err), tc.want)
			}
			if tc.check == nil && err == nil {
				checkDefaultFacts(t, host, image, facts)
			} else if tc.check != nil && !tc.check(facts) {
				t.Errorf("facts %+v", facts)
			}
		})
	}
}

type hostFactCase struct {
	name  string
	edit  func(t *testing.T, h *testHost)
	want  want
	check func(facts HostFacts) bool
}

// hostFactCases change the fixture's default host one way each.
func hostFactCases() []hostFactCase {
	write := func(path func(Paths) string, body string, mode os.FileMode) func(*testing.T, *testHost) {
		return func(t *testing.T, h *testHost) {
			h.mkdirLayout(t)
			writeArmFile(t, path(h.Paths), []byte(body), mode)
		}
	}
	stateInvalid := func(detail string) want { return want{Code: CodeArmHostStateInvalid, Detail: detail} }
	return []hostFactCase{
		{"default", nil, want{}, nil},
		{"release outside the root", func(t *testing.T, h *testHost) {
			replaceWithLink(t, h.Paths.OSRelease, strings.Repeat("../", 16)+"etc/os-release")
		}, want{}, func(f HostFacts) bool { return f.OSRelease == "" }},
		{"release without a link", func(t *testing.T, h *testHost) {
			os.Remove(h.Paths.OSRelease)
		}, want{}, func(f HostFacts) bool { return f.OSRelease == SupportedOS }},
		{"node name as YAML", write(func(p Paths) string { return p.K3sConfig }, "node-name: node-yaml\n", 0o644),
			want{}, func(f HostFacts) bool { return f.NodeName == "node-yaml" && f.Config.NodeKey == "node-yaml" }},
		{"two namespaces", func(t *testing.T, h *testHost) {
			mkdirArm(t, filepath.Join(h.Paths.Root, "var/log/pods/second_platform-runtime-1_0000"))
		}, want{}, func(f HostFacts) bool { return f.Config.Namespace == "" }},
		{"completion marker shared", func(t *testing.T, h *testHost) {
			os.Chmod(h.Paths.Completion, 0o640)
		}, want{}, func(f HostFacts) bool { return !f.CompletionValid && f.CompletionSHA256 == "" }},
		{"a directory where a file goes", func(t *testing.T, h *testHost) {
			mkdirArm(t, ArmCategoryPaths(h.Paths)[CategoryObserverProfile])
		}, want{}, func(f HostFacts) bool { return f.Files[CategoryObserverProfile] == digestUnreadable }},
		{"agent.json invalid", write(func(p Paths) string { return p.AgentState }, "[]", 0o600), want{},
			func(f HostFacts) bool { return f.AgentStateBad && f.AgentState == nil }},
		{"armed.json invalid", write(func(p Paths) string { return p.Armed }, "{}", 0o600), stateInvalid("armed"), nil},
		{"installed.json invalid", write(func(p Paths) string { return p.Installed }, "{}", 0o600),
			stateInvalid("installed"), nil},
		{"converge marker invalid", write(func(p Paths) string { return p.ConvergeMark }, "{", 0o600),
			stateInvalid("converge_marker"), nil},
		{"converge marker of builds only", write(func(p Paths) string { return p.ConvergeMark },
			`{"k3s":"`+strings.Repeat("a", 64)+`"}`, 0o600), want{},
			func(f HostFacts) bool { return f.ConvergeMarker == nil }},
		{"marker invalid", write(func(p Paths) string { return p.Marker }, "other\n", 0o644), want{},
			func(f HostFacts) bool { return f.Marker == MarkerInvalid }},
	}
}

// checkDefaultFacts compares the facts of the fixture's default host with what the test wrote.
func checkDefaultFacts(t *testing.T, host *testHost, image testImage, facts HostFacts) {
	t.Helper()
	marker := armMarkerFixture(t)
	if facts.Marker != MarkerAbsent || facts.OSRelease != SupportedOS || facts.NodeName != image.Config.NodeKey ||
		!facts.CompletionValid || !facts.BootstrapValid || facts.ConvergeState || facts.Config != image.Config ||
		facts.InstallSourceSHA != marker.InstallSourceSHA || facts.CompletionSHA256 == "" {
		t.Errorf("facts %+v", facts)
	}
	if facts.Agent != "" || facts.Installed != nil || facts.Armed != nil || facts.AgentState != nil ||
		facts.AgentStateBad || facts.ConvergeMarker != nil {
		t.Errorf("records %+v", facts)
	}
	checkFactDigests(t, host, facts)
}

// checkFactDigests: every category but the agent's has its file's digest, "" when absent.
func checkFactDigests(t *testing.T, host *testHost, facts HostFacts) {
	t.Helper()
	for category := range armCategories {
		want := ""
		if content, ok := host.Contents[category]; ok {
			want = armDigest(content)
		}
		if got, ok := facts.Files[category]; category != CategoryAgentBinary && (!ok || got != want) {
			t.Errorf("%s digest %q, want %q", category, got, want)
		}
	}
}
