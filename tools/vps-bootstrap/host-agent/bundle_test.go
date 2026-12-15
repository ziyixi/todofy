package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The bundle's tar cases are built here from fixtures/tar-cases.json's description, entry by entry, so every
// implementation builds the same tars.

// tarCaseEntry is one described tar entry.
type tarCaseEntry struct {
	Name     string            `json:"name"`
	Type     string            `json:"type"`
	Mode     *int64            `json:"mode"`
	Body     string            `json:"body"`
	Linkname string            `json:"linkname"`
	Records  map[string]string `json:"records"`
}

// tarCaseManifest is how a case changes the generated manifest.
type tarCaseManifest struct {
	Omit bool                       `json:"omit"`
	Raw  *string                    `json:"raw"`
	Drop []string                   `json:"drop"`
	Add  map[string]string          `json:"add"`
	Set  map[string]json.RawMessage `json:"set"`
}

// tarCaseMany is add_many: count regular files named prefix + index.
type tarCaseMany struct {
	Prefix string `json:"prefix"`
	Count  int    `json:"count"`
	Body   string `json:"body"`
}

// tarCase is one row of fixtures/tar-cases.json.
type tarCase struct {
	Name          string          `json:"name"`
	Remove        []string        `json:"remove"`
	Replace       []tarCaseEntry  `json:"replace"`
	Add           []tarCaseEntry  `json:"add"`
	AddFirst      []tarCaseEntry  `json:"add_first"`
	AddMany       *tarCaseMany    `json:"add_many"`
	Manifest      tarCaseManifest `json:"manifest"`
	TruncateBytes int             `json:"truncate_bytes"`
	Want          struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
		Target string `json:"target"`
	} `json:"want"`
}

// tarCaseFile is fixtures/tar-cases.json.
type tarCaseFile struct {
	Intent      Intent         `json:"intent"`
	BaseEntries []tarCaseEntry `json:"base_entries"`
	Cases       []tarCase      `json:"cases"`
}

// The stage name the tests use: the fixtures' request.
const testStageName = "6f1c2a4e-8b3d-4c5e-9f70-1a2b3c4d5e6f"

func loadTarCases(t testing.TB) tarCaseFile {
	t.Helper()
	var fixture tarCaseFile
	fixtureJSON(t, "tar-cases.json", &fixture)
	return fixture
}

// installedTestPolicy is the installed production policy the tar cases are checked against.
func installedTestPolicy(t testing.TB) Policy {
	t.Helper()
	var policy Policy
	fixtureJSON(t, "policy-production-test.json", &policy)
	return policy
}

// tarCaseEntries applies remove, replace, add_first, add and add_many to the base entries.
func tarCaseEntries(base []tarCaseEntry, c tarCase) []tarCaseEntry {
	removed := map[string]bool{}
	for _, name := range c.Remove {
		removed[name] = true
	}
	replaced := map[string]tarCaseEntry{}
	for _, entry := range c.Replace {
		replaced[entry.Name] = entry
	}
	entries := append([]tarCaseEntry{}, c.AddFirst...)
	for _, entry := range base {
		if removed[entry.Name] {
			continue
		}
		if replacement, ok := replaced[entry.Name]; ok {
			entry = replacement
		}
		entries = append(entries, entry)
	}
	entries = append(entries, c.Add...)
	if c.AddMany != nil {
		for index := 0; index < c.AddMany.Count; index++ {
			name := c.AddMany.Prefix + strconv.Itoa(index)
			entries = append(entries, tarCaseEntry{Name: name, Type: "file", Body: c.AddMany.Body})
		}
	}
	return entries
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// tarCaseManifestBody is the manifest a case appends: raw, or the canonical JSON of every regular file's digest with
// the case's drops, additions and top-level keys.
func tarCaseManifestBody(t testing.TB, entries []tarCaseEntry, change tarCaseManifest, sourceSHA string) []byte {
	t.Helper()
	if change.Raw != nil {
		return []byte(*change.Raw)
	}
	files := map[string]string{}
	for _, entry := range entries {
		if rel, ok := strings.CutPrefix(entry.Name, BundlePrefix); ok && entry.Type == "file" {
			files[rel] = sha256Hex([]byte(entry.Body))
		}
	}
	for _, rel := range change.Drop {
		delete(files, rel)
	}
	for rel, digest := range change.Add {
		files[rel] = digest
	}
	top := map[string]any{
		"files": files, "images": map[string]any{}, "profile": map[string]any{}, "schema_version": 1,
		"source_sha": sourceSHA,
	}
	for key, value := range change.Set {
		top[key] = value
	}
	raw, err := json.Marshal(top)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// tarCaseTypes maps a described type to its header type and default mode.
var tarCaseTypes = map[string]struct {
	flag byte
	mode int64
}{
	"file":       {tar.TypeReg, 0o644},
	"dir":        {tar.TypeDir, 0o755},
	"symlink":    {tar.TypeSymlink, 0o777},
	"hardlink":   {tar.TypeLink, 0o644},
	"char":       {tar.TypeChar, 0o600},
	"block":      {tar.TypeBlock, 0o600},
	"fifo":       {tar.TypeFifo, 0o600},
	"pax_global": {tar.TypeXGlobalHeader, 0},
}

func writeTarCaseEntry(t testing.TB, writer *tar.Writer, entry tarCaseEntry) {
	t.Helper()
	kind, ok := tarCaseTypes[entry.Type]
	if !ok {
		t.Fatalf("unknown entry type %q", entry.Type)
	}
	header := &tar.Header{
		Name: entry.Name, Typeflag: kind.flag, Mode: kind.mode, Linkname: entry.Linkname, ModTime: time.Unix(0, 0),
	}
	if entry.Mode != nil {
		header.Mode = *entry.Mode
	}
	if entry.Type == "file" {
		header.Size = int64(len(entry.Body))
	}
	if entry.Type == "pax_global" {
		// A global header carries its name and records only.
		header = &tar.Header{Name: entry.Name, Typeflag: kind.flag, PAXRecords: entry.Records, Format: tar.FormatPAX}
	}
	if err := writer.WriteHeader(header); err != nil {
		t.Fatalf("header %q: %v", entry.Name, err)
	}
	if _, err := writer.Write([]byte(entry.Body)); entry.Type == "file" && err != nil {
		t.Fatal(err)
	}
}

// buildTarCase is the case's tar, bytes as the description builds them.
func buildTarCase(t testing.TB, fixture tarCaseFile, c tarCase) []byte {
	t.Helper()
	entries := tarCaseEntries(fixture.BaseEntries, c)
	if !c.Manifest.Omit {
		body := tarCaseManifestBody(t, entries, c.Manifest, fixture.Intent.SourceSHA)
		entries = append(entries, tarCaseEntry{Name: BundlePrefix + bundleManifestName, Type: "file", Body: string(body)})
	}
	var out bytes.Buffer
	writer := tar.NewWriter(&out)
	for _, entry := range entries {
		writeTarCaseEntry(t, writer, entry)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()[:out.Len()-c.TruncateBytes]
}

// tarCaseIntent is the fixture's intent naming the tar's own size and digest.
func tarCaseIntent(intent Intent, raw []byte) Intent {
	intent.BundleBytes = int64(len(raw))
	intent.BundleSHA256 = sha256Hex(raw)
	return intent
}

// stubBundlePolicyCheck stands in for CheckBundlePolicy in the bundle's own unit tests: a strictly decoded policy
// with an epoch, of the installed kind and the intent's epoch.
func stubBundlePolicyCheck(raw []byte, intent Intent, installed Policy) (Policy, error) {
	var policy Policy
	if decodeOne(raw, &policy, true) != nil || policy.Epoch < 1 || policy.Protocol != Protocol {
		return Policy{}, refuse(CodeBundleInvalid, DetailPolicyInvalid)
	}
	if policy.Kind != installed.Kind {
		return Policy{}, refuse(CodeBundleInvalid, DetailPolicyKind)
	}
	if policy.Epoch != intent.Epoch {
		return Policy{}, refuse(CodeBundleInvalid, DetailPolicyEpoch)
	}
	return policy, nil
}

// stageTestSource writes raw where the stage reads it from and opens it.
func stageTestSource(t testing.TB, raw []byte) *os.File {
	t.Helper()
	path := filepath.Join(t.TempDir(), BundleFile)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	source, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { source.Close() })
	return source
}

// stageTestRequest is a request staging raw against intent.
func stageTestRequest(t testing.TB, raw []byte, intent Intent, check BundlePolicyCheck) StageRequest {
	t.Helper()
	intentRaw, err := json.Marshal(intent)
	if err != nil {
		t.Fatal(err)
	}
	return StageRequest{
		Name: testStageName, Source: stageTestSource(t, raw), IntentRaw: intentRaw, Intent: intent,
		Installed: installedTestPolicy(t), CheckPolicy: check,
	}
}

// checkTarCaseAnswer compares one pass's answer with the case's.
func checkTarCaseAnswer(t *testing.T, pass string, c tarCase, bundle Bundle, err error) {
	t.Helper()
	if got := errorCode(err); got != (want{Code: c.Want.Code, Detail: c.Want.Detail}) {
		t.Fatalf("%s: got %+v, want %s/%s", pass, got, c.Want.Code, c.Want.Detail)
	}
	if err == nil && bundle.Target != c.Want.Target {
		t.Fatalf("%s: target %s, want %s", pass, bundle.Target, c.Want.Target)
	}
}

// runTarCase checks one case through the scan and through staging; a refused stage leaves nothing behind.
func runTarCase(t *testing.T, fixture tarCaseFile, c tarCase, check BundlePolicyCheck) {
	raw := buildTarCase(t, fixture, c)
	intent := tarCaseIntent(fixture.Intent, raw)
	installed := installedTestPolicy(t)
	bundle, err := tarScanner{CheckPolicy: check}.Scan(bytes.NewReader(raw), intent, installed)
	checkTarCaseAnswer(t, "scan", c, bundle, err)
	paths := requestTestPaths(t)
	bundle, err = StageBundle(paths, selfIDs(), stageTestRequest(t, raw, intent, check))
	checkTarCaseAnswer(t, "stage", c, bundle, err)
	_, statErr := os.Lstat(paths.Stage(testStageName))
	if (err == nil) != (statErr == nil) {
		t.Fatalf("stage kept %v for answer %v", statErr == nil, err)
	}
}

func TestTarCases(t *testing.T) {
	fixture := loadTarCases(t)
	if len(fixture.Cases) < 40 {
		t.Fatalf("only %d tar cases", len(fixture.Cases))
	}
	_, probe := CheckBundlePolicy([]byte("{}"), Intent{}, Policy{})
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) { runTarCase(t, fixture, c, stubBundlePolicyCheck) })
		t.Run(c.Name+"/policy", func(t *testing.T) {
			needsWork(t, probe)
			runTarCase(t, fixture, c, CheckBundlePolicy)
		})
	}
}

func TestTargetCases(t *testing.T) {
	var fixture struct {
		Components []string `json:"components"`
		Cases      []struct {
			Name   string            `json:"name"`
			Files  map[string]string `json:"files"`
			Want   string            `json:"want"`
			Target string            `json:"target"`
		} `json:"cases"`
	}
	fixtureJSON(t, "target-cases.json", &fixture)
	if strings.Join(fixture.Components, ",") != strings.Join(TargetComponents, ",") {
		t.Fatalf("components %v", fixture.Components)
	}
	if !sort.StringsAreSorted(TargetComponents) {
		t.Fatal("components are not sorted")
	}
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			target, err := ComputeTarget(c.Files)
			if got := errorCode(err); got.Code != c.Want || target != c.Target {
				t.Fatalf("got %s %+v, want %s %s", target, got, c.Target, c.Want)
			}
			if err != nil && errorCode(err).Detail != DetailComponentMissing {
				t.Fatalf("detail %v", err)
			}
		})
	}
}

// validTestTar is the fixtures' valid bundle and its intent.
func validTestTar(t testing.TB) ([]byte, Intent) {
	t.Helper()
	fixture := loadTarCases(t)
	for _, c := range fixture.Cases {
		if c.Name == "valid" {
			raw := buildTarCase(t, fixture, c)
			return raw, tarCaseIntent(fixture.Intent, raw)
		}
	}
	t.Fatal("no valid tar case")
	return nil, Intent{}
}

// stageValidTestTar stages the valid bundle under a new temporary host.
func stageValidTestTar(t *testing.T) (Paths, StageRequest, Bundle) {
	t.Helper()
	raw, intent := validTestTar(t)
	paths := requestTestPaths(t)
	request := stageTestRequest(t, raw, intent, stubBundlePolicyCheck)
	bundle, err := StageBundle(paths, selfIDs(), request)
	if err != nil {
		t.Fatal(err)
	}
	return paths, request, bundle
}

// modeOf is path's permission bits, not following a link.
func modeOf(t *testing.T, path string) os.FileMode {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Mode()
}

func TestStageBundleKeepsOnlyBundleAndIntent(t *testing.T) {
	paths, request, bundle := stageValidTestTar(t)
	stage := paths.Stage(testStageName)
	entries, err := os.ReadDir(stage)
	if err != nil || len(entries) != 2 || entries[0].Name() != stageBundleName || entries[1].Name() != stageIntentName {
		t.Fatalf("stage holds %v %v", entries, err)
	}
	if raw, _ := os.ReadFile(filepath.Join(stage, stageIntentName)); !bytes.Equal(raw, request.IntentRaw) {
		t.Fatalf("intent %q", raw)
	}
	manifest, _ := os.ReadFile(filepath.Join(bundle.Dir, bundleManifestName))
	if bundle.Dir != filepath.Join(stage, stageBundleName) || bundle.ManifestSHA256 != sha256Hex(manifest) {
		t.Fatalf("bundle %+v", bundle)
	}
	for path, mode := range map[string]os.FileMode{
		paths.StageDir:                         os.ModeDir | 0o700,
		stage:                                  os.ModeDir | 0o700,
		filepath.Join(stage, stageIntentName):  0o600,
		bundle.Dir:                             os.ModeDir | 0o755,
		filepath.Join(bundle.Dir, "units"):     os.ModeDir | 0o755,
		filepath.Join(bundle.Dir, "installer"): os.ModeDir | 0o755,
		filepath.Join(bundle.Dir, "installer", "host-agent"):  0o755,
		filepath.Join(bundle.Dir, "installer", "converge.py"): 0o644,
		filepath.Join(bundle.Dir, bundleManifestName):         0o644,
	} {
		if got := modeOf(t, path); got != mode {
			t.Errorf("%s: mode %v, want %v", filepath.Base(path), got, mode)
		}
	}
	if bundle.Sequence.Sequence != request.Intent.Sequence || bundle.Policy.Kind != KindProduction {
		t.Fatalf("bundle %+v", bundle)
	}
}

func TestStageBundleCleansUp(t *testing.T) {
	raw, intent := validTestTar(t)
	other := intent
	other.BundleSHA256 = strings.Repeat("0", 64)
	longer := intent
	longer.BundleBytes--
	shorter := intent
	shorter.BundleBytes++
	cases := map[string]struct {
		intent Intent
		check  BundlePolicyCheck
		want   want
	}{
		"digest":   {other, stubBundlePolicyCheck, want{CodeBundleInvalid, DetailBundleDigest}},
		"longer":   {longer, stubBundlePolicyCheck, want{CodeBundleInvalid, DetailBundleSize}},
		"shorter":  {shorter, stubBundlePolicyCheck, want{CodeBundleIncomplete, ""}},
		"no_check": {intent, nil, want{CodeHostStateInvalid, bundleDetailPolicyCheck}},
		"other_kind": {intent, func(raw []byte, intent Intent, installed Policy) (Policy, error) {
			return Policy{}, refuse(CodeBundleInvalid, DetailPolicyKind)
		}, want{CodeBundleInvalid, DetailPolicyKind}},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			paths := requestTestPaths(t)
			stale := filepath.Join(paths.Stage(testStageName), "stale")
			if err := os.MkdirAll(stale, 0o700); err != nil {
				t.Fatal(err)
			}
			_, err := StageBundle(paths, selfIDs(), stageTestRequest(t, raw, c.intent, c.check))
			if got := errorCode(err); got != c.want {
				t.Fatalf("got %+v, want %+v", got, c.want)
			}
			if entries, err := os.ReadDir(paths.StageDir); err != nil || len(entries) != 0 {
				t.Fatalf("left %v %v", entries, err)
			}
		})
	}
}

func TestStageBundleRefusesItsDirectory(t *testing.T) {
	raw, intent := validTestTar(t)
	request := stageTestRequest(t, raw, intent, stubBundlePolicyCheck)
	paths := requestTestPaths(t)
	if err := os.Symlink(t.TempDir(), paths.StageDir); err != nil {
		t.Fatal(err)
	}
	if _, err := StageBundle(paths, selfIDs(), request); errorCode(err) != (want{CodeHostStateInvalid,
		bundleDetailStageDir}) {
		t.Fatalf("linked stage directory: %v", err)
	}
	notRoots := selfIDs()
	notRoots.Root++
	if _, err := StageBundle(requestTestPaths(t), notRoots, request); errorCode(err).Code != CodeHostStateInvalid {
		t.Fatalf("stage directory of another owner: %v", err)
	}
	for _, name := range []string{"", "..", "a/b", "UPPER"} {
		request.Name = name
		if _, err := StageBundle(requestTestPaths(t), selfIDs(), request); errorCode(err).Code != CodeHostStateInvalid {
			t.Errorf("stage name %q: %v", name, err)
		}
	}
}

func TestRehashStage(t *testing.T) {
	cases := map[string]struct {
		change func(t *testing.T, dir string)
		digest func(string) string
		want   string
	}{
		"unchanged": {want: ""},
		"byte_code": {change: func(t *testing.T, dir string) {
			cache := filepath.Join(dir, "installer", "__pycache__")
			if err := os.Mkdir(cache, 0o755); err != nil {
				t.Fatal(err)
			}
			writeTestFile(t, filepath.Join(cache, "config.cpython-314.pyc"), []byte("pyc"), 0o644)
		}, want: ""},
		"changed_file": {change: func(t *testing.T, dir string) {
			writeTestFile(t, filepath.Join(dir, "runtime.json"), []byte("{\"x\":1}\n"), 0o644)
		}, want: CodeStageMissing},
		"missing_file": {change: func(t *testing.T, dir string) {
			os.Remove(filepath.Join(dir, "installer", "converge.py"))
		}, want: CodeStageMissing},
		"extra_file": {change: func(t *testing.T, dir string) {
			writeTestFile(t, filepath.Join(dir, "installer", "extra.py"), []byte("x"), 0o644)
		}, want: CodeStageMissing},
		"extra_source_in_cache": {change: func(t *testing.T, dir string) {
			cache := filepath.Join(dir, "__pycache__")
			if err := os.Mkdir(cache, 0o755); err != nil {
				t.Fatal(err)
			}
			writeTestFile(t, filepath.Join(cache, "json.py"), []byte("x"), 0o644)
		}, want: CodeStageMissing},
		"linked_file": {change: func(t *testing.T, dir string) {
			path := filepath.Join(dir, "runtime.json")
			os.Remove(path)
			if err := os.Symlink(filepath.Join(dir, "versions.json"), path); err != nil {
				t.Fatal(err)
			}
		}, want: CodeStageMissing},
		"changed_manifest": {change: func(t *testing.T, dir string) {
			writeTestFile(t, filepath.Join(dir, bundleManifestName), []byte("{}"), 0o644)
		}, want: CodeStageMissing},
		"other_digest":  {digest: func(string) string { return strings.Repeat("0", 64) }, want: CodeStageMissing},
		"stage_removed": {change: func(t *testing.T, dir string) { os.RemoveAll(filepath.Dir(dir)) }, want: CodeStageMissing},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			paths, _, bundle := stageValidTestTar(t)
			if c.change != nil {
				c.change(t, bundle.Dir)
			}
			digest := bundle.ManifestSHA256
			if c.digest != nil {
				digest = c.digest(digest)
			}
			if got := errorCode(RehashStage(paths, testStageName, digest)); got.Code != c.want {
				t.Fatalf("got %+v, want %s", got, c.want)
			}
		})
	}
}

func TestPruneStages(t *testing.T) {
	paths := requestTestPaths(t)
	if err := PruneStages(paths, "a"); err != nil {
		t.Fatalf("no stage directory: %v", err)
	}
	for _, name := range []string{"a", "b", "c"} {
		if err := os.MkdirAll(filepath.Join(paths.Stage(name), "bundle"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := PruneStages(paths, "b", "", "absent"); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(paths.StageDir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "b" {
		t.Fatalf("kept %v %v", entries, err)
	}
}

// countingReader counts what reaches it, as verify's hashing reader does.
type countingReader struct {
	r     io.Reader
	count int
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.count += n
	return n, err
}

// Scan reads a tar to its end, padding after the end blocks included, whatever its answer.
func TestScanReadsToTheEnd(t *testing.T) {
	raw, intent := validTestTar(t)
	padded := append(append([]byte{}, raw...), make([]byte, 10240)...)
	for name, input := range map[string][]byte{"valid": padded, "refused": append([]byte("junk"), padded...)} {
		counter := &countingReader{r: bytes.NewReader(input)}
		_, err := tarScanner{CheckPolicy: stubBundlePolicyCheck}.Scan(counter, intent, installedTestPolicy(t))
		if counter.count != len(input) || (name == "valid") != (err == nil) {
			t.Errorf("%s: read %d of %d, %v", name, counter.count, len(input), err)
		}
	}
}

// Names the rules accept and refuse beyond the tar cases.
func TestCheckEntryName(t *testing.T) {
	cases := []struct {
		name string
		dir  bool
		rel  string
		ok   bool
	}{
		{"bundle/", true, "", true},
		{"bundle", true, "", true},
		{"bundle/units", true, "units", true},
		{"bundle/units/", true, "units", true},
		{"bundle/units/a", false, "units/a", true},
		{"bundle/units/a/", false, "", false},
		{"bundle/", false, "", false},
		{"bundle//", true, "", false},
		{"bundle/a\u0085b", false, "", false},
		{"bundle/\xff", false, "", false},
		{"bundle/café", false, "café", true},
		{"bundle/" + strings.Repeat("d/", 14) + "f", false, strings.Repeat("d/", 14) + "f", true},
		{"bundle/" + strings.Repeat("n", MaxPathBytes-len(BundlePrefix)), false,
			strings.Repeat("n", MaxPathBytes-len(BundlePrefix)), true},
		{"bundle/" + strings.Repeat("n", MaxPathBytes-len(BundlePrefix)+1), false, "", false},
	}
	for _, c := range cases {
		rel, err := checkEntryName(c.name, c.dir)
		if (err == nil) != c.ok || rel != c.rel {
			t.Errorf("%q dir=%v: %q %v", c.name, c.dir, rel, err)
		}
		if err != nil && errorCode(err) != (want{CodeBundleInvalid, DetailEntryPath}) {
			t.Errorf("%q: %v", c.name, err)
		}
	}
}

// A file where a directory must be, either way round, is a duplicate name; both passes agree.
func TestTarFileDirectoryConflicts(t *testing.T) {
	cases := [][]tarCaseEntry{
		{{Name: "bundle/a", Type: "file"}, {Name: "bundle/a/b", Type: "file"}},
		{{Name: "bundle/a/b", Type: "file"}, {Name: "bundle/a", Type: "file"}},
		{{Name: "bundle/a/", Type: "dir"}, {Name: "bundle/a", Type: "file"}},
		{{Name: "bundle/a", Type: "file"}, {Name: "bundle/a/", Type: "dir"}},
	}
	for index, entries := range cases {
		var out bytes.Buffer
		writer := tar.NewWriter(&out)
		for _, entry := range entries {
			writeTarCaseEntry(t, writer, entry)
		}
		writer.Close()
		if _, err := readTar(bytes.NewReader(out.Bytes()), discardSink{}); errorCode(err) != (want{CodeBundleInvalid,
			DetailEntryDuplicate}) {
			t.Errorf("case %d: %v", index, err)
		}
	}
}
