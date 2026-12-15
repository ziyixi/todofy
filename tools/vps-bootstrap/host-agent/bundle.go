package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/sys/unix"
)

// The bundle tar: its rules, staging, T and re-hashing a kept stage (contract "Bundle"; fixtures/tar-cases.json,
// fixtures/target-cases.json).

// Bundle check names (the detail of BUNDLE_INVALID).
const (
	DetailTarFormat        = "tar_format"
	DetailEntryType        = "entry_type"
	DetailEntryPath        = "entry_path"
	DetailEntryDuplicate   = "entry_duplicate"
	DetailEntryMode        = "entry_mode"
	DetailEntryCount       = "entry_count"
	DetailEntrySize        = "entry_size"
	DetailManifestMissing  = "manifest_missing"
	DetailManifestInvalid  = "manifest_invalid"
	DetailEntryUnlisted    = "entry_unlisted"
	DetailEntryMissing     = "entry_missing"
	DetailEntryDigest      = "entry_digest"
	DetailSequenceInvalid  = "sequence_invalid"
	DetailSequenceMismatch = "sequence_mismatch"
	DetailPolicyInvalid    = "policy_invalid"
	DetailPolicyKind       = "policy_kind"
	DetailPolicyEpoch      = "policy_epoch"
	DetailComponentMissing = "target_component_missing"
	DetailBundleSize       = "bundle_size"
	DetailBundleDigest     = "bundle_digest"
)

// Staging's own details: a stage root could not write is BUNDLE_INCOMPLETE (retryable: nothing on the host changed
// and the stage is gone), a stage directory that is not root's is HOST_STATE_INVALID.
const (
	bundleDetailStageWrite  = "stage_write"
	bundleDetailStageDir    = "stage_dir"
	bundleDetailStageName   = "stage_name"
	bundleDetailStagePrune  = "stage_prune"
	bundleDetailPolicyCheck = "policy_check"
)

// BundlePrefix is the one top-level directory every entry is under.
const BundlePrefix = "bundle/"

// TargetComponents are the manifest paths whose digests make T, sorted.
var TargetComponents = []string{
	"installer/connector-upgrade",
	"installer/host-agent",
	"trust-policy.json",
	"units/cloudflared-platform-upgrade.path",
	"units/cloudflared-platform-upgrade.service",
	"units/cloudflared-platform@.service",
	"units/host-converge-recover.service",
	"units/host-converge.path",
	"units/host-converge.service",
	"units/k3s-config.yaml",
	"units/k3s.service",
	"units/personal-cloud-systemd-observer-v1",
	"versions.json",
}

// The bundle's files the content rules read, relative to bundle/.
const (
	bundleManifestName = "manifest.json"
	bundleSequenceName = "sequence.json"
	bundlePolicyName   = "trust-policy.json"
)

// A stage's own entries: the copy of the tar (removed once extracted), the intent's bytes and the extracted bundle.
const (
	stageTarName    = "bundle.tar"
	stageIntentName = "intent.json"
	stageBundleName = "bundle"
)

// tarSpecialBits are setuid, setgid and sticky in a tar header's mode.
const tarSpecialBits = 0o7000

// stageNamePattern is a stage's name: a request's UUID or arm-<sequence>, one path component.
var stageNamePattern = regexp.MustCompile(`^[0-9a-z][0-9a-z-]{0,63}$`)

// entrySink receives a bundle's accepted entries: a scan discards them, staging writes them under the stage.
type entrySink interface {
	// Dir creates the directory rel (relative to bundle/, "" for bundle/ itself), root-owned 0755.
	Dir(rel string) error
	// File writes rel from r, root-owned, 0755 if executable else 0644, and gives the SHA-256 of what it wrote.
	File(rel string, executable bool, r io.Reader) (string, error)
}

// discardSink is the scan's sink: it hashes and writes nothing.
type discardSink struct{}

func (discardSink) Dir(string) error { return nil }
func (discardSink) File(_ string, _ bool, r io.Reader) (string, error) {
	digest := sha256.New()
	if _, err := io.Copy(digest, r); err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

// tarContents is what one pass over the tar gathers for the content checks.
type tarContents struct {
	Files    map[string]string // path relative to bundle/ → SHA-256, every regular file but manifest.json
	Dirs     []string          // directories relative to bundle/
	Manifest []byte            // manifest.json (at most MaxManifestBytes); nil when absent
	Sequence []byte            // sequence.json (at most MaxSmallFile); nil when absent
	Policy   []byte            // trust-policy.json (at most MaxSmallFile); nil when absent
}

// tarEntry is one header readTar accepted.
type tarEntry struct {
	rel        string
	dir        bool
	executable bool
}

// tarWalk is readTar's bookkeeping across entries.
type tarWalk struct {
	contents tarContents
	count    int
	names    map[string]bool // every entry's path
	files    map[string]bool // the regular files' paths
	parents  map[string]bool // every path that is, or must be, a directory
}

// tarSource remembers a failed read of the tar itself, so a short tar is told apart from a failed write.
type tarSource struct {
	r   io.Reader
	err error
}

func (s *tarSource) Read(p []byte) (int, error) {
	n, err := s.r.Read(p)
	if err != nil && !errors.Is(err, io.EOF) {
		s.err = err
	}
	return n, err
}

// tarCapture keeps the first limit bytes written to it and counts the rest away, so an oversize file is seen as such
// without being held.
type tarCapture struct {
	limit int
	data  []byte
}

func (c *tarCapture) Write(p []byte) (int, error) {
	if room := c.limit - len(c.data); room > 0 {
		c.data = append(c.data, p[:min(room, len(p))]...)
	}
	return len(p), nil
}

// readTar applies tar rules 1 to 3 to every entry (tar_format, entry_type, entry_path, entry_duplicate, entry_mode,
// entry_count, entry_size), passing accepted entries to sink, and gathers the contents the later rules check.
func readTar(r io.Reader, sink entrySink) (tarContents, error) {
	walk := tarWalk{
		contents: tarContents{Files: map[string]string{}, Dirs: []string{}},
		names:    map[string]bool{},
		files:    map[string]bool{},
		parents:  map[string]bool{},
	}
	reader := tar.NewReader(r)
	for {
		header, err := reader.Next()
		if errors.Is(err, io.EOF) {
			return walk.contents, nil
		}
		// A name the reader itself calls insecure still gets the type check first; the name check refuses it.
		insecure := err != nil && header != nil && errors.Is(err, tar.ErrInsecurePath)
		if err != nil && !insecure {
			return tarContents{}, refuse(CodeBundleInvalid, DetailTarFormat)
		}
		entry, err := walk.admit(header, insecure)
		if err != nil {
			return tarContents{}, err
		}
		if err := walk.extract(entry, reader, sink); err != nil {
			return tarContents{}, err
		}
	}
}

// admit applies rules 1 to 3 to one header in the contract's order: count, type, path, duplicate, mode, size.
func (w *tarWalk) admit(header *tar.Header, insecure bool) (tarEntry, error) {
	if w.count >= MaxTarEntries {
		return tarEntry{}, refuse(CodeBundleInvalid, DetailEntryCount)
	}
	w.count++
	dir, err := entryIsDir(header)
	if err != nil {
		return tarEntry{}, err
	}
	rel, err := checkEntryName(header.Name, dir)
	if err != nil {
		return tarEntry{}, err
	}
	if insecure {
		return tarEntry{}, refuse(CodeBundleInvalid, DetailEntryPath)
	}
	if err := w.claim(rel, dir); err != nil {
		return tarEntry{}, err
	}
	if header.Mode&tarSpecialBits != 0 {
		return tarEntry{}, refuse(CodeBundleInvalid, DetailEntryMode)
	}
	if !dir && header.Size > MaxTarFileBytes {
		return tarEntry{}, refuse(CodeBundleInvalid, DetailEntrySize)
	}
	return tarEntry{rel: rel, dir: dir, executable: !dir && header.Mode&0o111 != 0}, nil
}

// entryIsDir is rule 1's type part: a regular file or a directory, and no sparse file in any of tar's forms.
func entryIsDir(header *tar.Header) (bool, error) {
	for key := range header.PAXRecords {
		if strings.HasPrefix(key, "GNU.sparse.") {
			return false, refuse(CodeBundleInvalid, DetailEntryType)
		}
	}
	switch header.Typeflag {
	case tar.TypeReg:
		return false, nil
	case tar.TypeDir:
		return true, nil
	}
	return false, refuse(CodeBundleInvalid, DetailEntryType)
}

// claim records rel and refuses a name seen before, including a file named like a directory another entry needs and
// an entry under a file (entry_duplicate): staging and the scan then always agree.
func (w *tarWalk) claim(rel string, dir bool) error {
	duplicate := refuse(CodeBundleInvalid, DetailEntryDuplicate)
	if w.names[rel] || (!dir && w.parents[rel]) {
		return duplicate
	}
	for parent := bundleParent(rel); parent != ""; parent = bundleParent(parent) {
		if w.files[parent] {
			return duplicate
		}
	}
	w.names[rel] = true
	if dir {
		w.parents[rel] = true
	} else {
		w.files[rel] = true
	}
	for parent := bundleParent(rel); parent != ""; parent = bundleParent(parent) {
		w.parents[parent] = true
	}
	return nil
}

// extract passes one accepted entry to the sink and keeps what the content rules read.
func (w *tarWalk) extract(entry tarEntry, r io.Reader, sink entrySink) error {
	if entry.dir {
		if err := sink.Dir(entry.rel); err != nil {
			return stageWriteError(err)
		}
		w.contents.Dirs = append(w.contents.Dirs, entry.rel)
		return nil
	}
	source := &tarSource{r: r}
	var capture *tarCapture
	switch entry.rel {
	case bundleManifestName:
		capture = &tarCapture{limit: MaxManifestBytes + 1}
	case bundleSequenceName, bundlePolicyName:
		capture = &tarCapture{limit: MaxSmallFile + 1}
	}
	var reader io.Reader = source
	if capture != nil {
		reader = io.TeeReader(source, capture)
	}
	digest, err := sink.File(entry.rel, entry.executable, reader)
	if source.err != nil {
		return refuse(CodeBundleInvalid, DetailTarFormat)
	}
	if err != nil {
		return stageWriteError(err)
	}
	w.keep(entry.rel, digest, capture)
	return nil
}

// keep records one file: its digest, and the bytes of the files the content rules read (never nil once seen).
func (w *tarWalk) keep(rel, digest string, capture *tarCapture) {
	if capture != nil {
		kept := append([]byte{}, capture.data...)
		switch rel {
		case bundleManifestName:
			w.contents.Manifest = kept
			return
		case bundleSequenceName:
			w.contents.Sequence = kept
		case bundlePolicyName:
			w.contents.Policy = kept
		}
	}
	w.contents.Files[rel] = digest
}

// stageWriteError is a sink's failure: its own code when it has one, else the stage's write failure.
func stageWriteError(err error) error {
	var coded *codeError
	if errors.As(err, &coded) {
		return err
	}
	return refuse(CodeBundleIncomplete, bundleDetailStageWrite)
}

// bundleParent is a relative path's directory ("" at the top).
func bundleParent(rel string) string {
	if index := strings.LastIndexByte(rel, '/'); index >= 0 {
		return rel[:index]
	}
	return ""
}

// checkEntryName is rule 2's path part: "bundle/" or "bundle/" plus a clean relative path, at most MaxPathParts
// components and MaxPathBytes bytes, no "." or ".." or empty component, no backslash or control character. It returns
// the path relative to bundle/. A directory's one trailing slash is optional; a file has none.
func checkEntryName(name string, dir bool) (string, error) {
	bad := refuse(CodeBundleInvalid, DetailEntryPath)
	if name == "" || len(name) > MaxPathBytes || !utf8.ValidString(name) {
		return "", bad
	}
	for _, char := range name {
		if char == '\\' || unicode.IsControl(char) {
			return "", bad
		}
	}
	trimmed := name
	if dir {
		trimmed = strings.TrimSuffix(name, "/")
	}
	if trimmed == strings.TrimSuffix(BundlePrefix, "/") {
		if dir {
			return "", nil
		}
		return "", bad
	}
	rel, ok := strings.CutPrefix(trimmed, BundlePrefix)
	if !ok {
		return "", bad
	}
	parts := strings.Split(rel, "/")
	if len(parts)+1 > MaxPathParts {
		return "", bad
	}
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return "", bad
		}
	}
	return rel, nil
}

// checkContents is rules 4 and 5 and T: the manifest against the files and directories seen, sequence.json and the
// bundle's policy against the intent and the installed policy. Last, the manifest names the intent's commit
// (CheckManifestSource).
func checkContents(contents tarContents, intent Intent, installed Policy, checkPolicy BundlePolicyCheck) (Bundle,
	error,
) {
	manifest, err := parseManifest(contents.Manifest)
	if err != nil {
		return Bundle{}, err
	}
	if err := checkListing(contents, manifest.Files); err != nil {
		return Bundle{}, err
	}
	sequence, err := checkSequence(contents.Sequence, intent)
	if err != nil {
		return Bundle{}, err
	}
	policy, err := checkPolicyFile(contents.Policy, intent, installed, checkPolicy)
	if err != nil {
		return Bundle{}, err
	}
	target, err := ComputeTarget(manifest.Files)
	if err != nil {
		return Bundle{}, err
	}
	if err := CheckManifestSource(manifest, intent); err != nil {
		return Bundle{}, err
	}
	digest := sha256.Sum256(contents.Manifest)
	return Bundle{
		Manifest:       manifest,
		ManifestSHA256: hex.EncodeToString(digest[:]),
		Sequence:       sequence,
		Policy:         policy,
		Target:         target,
	}, nil
}

// bundleMember decodes one member of a JSON object by its exact key.
func bundleMember(members map[string]json.RawMessage, key string, value any) bool {
	raw, ok := members[key]
	return ok && json.Unmarshal(raw, value) == nil
}

// parseManifest is rule 4's manifest part: one JSON object with schema_version 1, source_sha and files (each a clean
// path below bundle/ that is not the manifest, to a SHA-256); profile, when present, as the arm reads it. Other keys
// are the installer's. Keys are matched exactly, not as Go's decoder folds case.
func parseManifest(raw []byte) (Manifest, error) {
	if raw == nil {
		return Manifest{}, refuse(CodeBundleInvalid, DetailManifestMissing)
	}
	invalid := refuse(CodeBundleInvalid, DetailManifestInvalid)
	var members map[string]json.RawMessage
	if len(raw) > MaxManifestBytes || decodeOne(raw, &members, false) != nil || members == nil {
		return Manifest{}, invalid
	}
	var manifest Manifest
	if !bundleMember(members, "schema_version", &manifest.SchemaVersion) || manifest.SchemaVersion != 1 ||
		!bundleMember(members, "source_sha", &manifest.SourceSHA) || !sourcePattern.MatchString(manifest.SourceSHA) ||
		!bundleMember(members, "files", &manifest.Files) || manifest.Files == nil {
		return Manifest{}, invalid
	}
	if _, ok := members["profile"]; ok && !bundleMember(members, "profile", &manifest.Profile) {
		return Manifest{}, invalid
	}
	for rel, digest := range manifest.Files {
		if _, err := checkEntryName(BundlePrefix+rel, false); err != nil || rel == bundleManifestName ||
			!sha256Pattern.MatchString(digest) {
			return Manifest{}, invalid
		}
	}
	return manifest, nil
}

// checkListing is rule 4's listing part: every file listed (a directory holding no listed file counts as unlisted),
// every listed file present, every digest the listed one.
func checkListing(contents tarContents, listed map[string]string) error {
	holders := map[string]bool{"": len(listed) > 0}
	for rel := range listed {
		for parent := bundleParent(rel); parent != ""; parent = bundleParent(parent) {
			holders[parent] = true
		}
	}
	for rel := range contents.Files {
		if _, ok := listed[rel]; !ok {
			return refuse(CodeBundleInvalid, DetailEntryUnlisted)
		}
	}
	for _, dir := range contents.Dirs {
		if !holders[dir] {
			return refuse(CodeBundleInvalid, DetailEntryUnlisted)
		}
	}
	for rel := range listed {
		if _, ok := contents.Files[rel]; !ok {
			return refuse(CodeBundleInvalid, DetailEntryMissing)
		}
	}
	for rel, digest := range listed {
		if contents.Files[rel] != digest {
			return refuse(CodeBundleInvalid, DetailEntryDigest)
		}
	}
	return nil
}

// parseSequence decodes sequence.json: exactly epoch, protocol, sequence and source_sha, each of its form.
func parseSequence(raw []byte) (Sequence, bool) {
	var members map[string]json.RawMessage
	if raw == nil || len(raw) > MaxSmallFile || decodeOne(raw, &members, false) != nil || len(members) != 4 {
		return Sequence{}, false
	}
	var sequence Sequence
	if !bundleMember(members, "epoch", &sequence.Epoch) || !bundleMember(members, "protocol", &sequence.Protocol) ||
		!bundleMember(members, "sequence", &sequence.Sequence) ||
		!bundleMember(members, "source_sha", &sequence.SourceSHA) {
		return Sequence{}, false
	}
	valid := sequence.Protocol == Protocol && sourcePattern.MatchString(sequence.SourceSHA) &&
		sequence.Epoch >= 1 && sequence.Epoch <= MaxSafeInteger &&
		sequence.Sequence >= 1 && sequence.Sequence <= MaxSafeInteger
	return sequence, valid
}

// checkSequence is rule 5's sequence part: sequence.json present and well formed (sequence_invalid) and naming the
// intent's epoch, sequence and commit (sequence_mismatch).
func checkSequence(raw []byte, intent Intent) (Sequence, error) {
	sequence, ok := parseSequence(raw)
	if !ok {
		return Sequence{}, refuse(CodeBundleInvalid, DetailSequenceInvalid)
	}
	if sequence.Epoch != intent.Epoch || sequence.Sequence != intent.Sequence || sequence.SourceSHA != intent.SourceSHA {
		return Sequence{}, refuse(CodeBundleInvalid, DetailSequenceMismatch)
	}
	return sequence, nil
}

// checkPolicyFile is rule 5's policy part: trust-policy.json present, within its cap, then checkPolicy.
func checkPolicyFile(raw []byte, intent Intent, installed Policy, checkPolicy BundlePolicyCheck) (Policy, error) {
	if raw == nil || len(raw) > MaxSmallFile {
		return Policy{}, refuse(CodeBundleInvalid, DetailPolicyInvalid)
	}
	if checkPolicy == nil {
		return Policy{}, refuse(CodeHostStateInvalid, bundleDetailPolicyCheck)
	}
	return checkPolicy(raw, intent, installed)
}

// ComputeTarget is T: the SHA-256 of the canonical JSON object mapping each TargetComponents path to its digest. A
// missing component is BUNDLE_INVALID (target_component_missing).
func ComputeTarget(files map[string]string) (string, error) {
	components := make(map[string]string, len(TargetComponents))
	for _, rel := range TargetComponents {
		digest, ok := files[rel]
		if !ok {
			return "", refuse(CodeBundleInvalid, DetailComponentMissing)
		}
		components[rel] = digest
	}
	var encoded bytes.Buffer
	encoder := json.NewEncoder(&encoded)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(components); err != nil {
		return "", refuse(CodeBundleInvalid, DetailManifestInvalid)
	}
	sum := sha256.Sum256(bytes.TrimSuffix(encoded.Bytes(), []byte("\n")))
	return hex.EncodeToString(sum[:]), nil
}

// tarScanner is the read-only BundleScanner (verify).
type tarScanner struct {
	CheckPolicy BundlePolicyCheck
}

// Scan reads the tar once through discardSink and checks its contents; it never writes. It does not check the tar's
// size or SHA-256 against the intent (its caller hashes what it reads), so it reads source to its end, at most
// MaxBundleBytes+1 bytes, whatever the answer: bytes after the tar's end still reach the caller's hash.
func (s tarScanner) Scan(source io.Reader, intent Intent, installed Policy) (Bundle, error) {
	contents, err := readTar(source, discardSink{})
	bundle := Bundle{}
	if err == nil {
		bundle, err = checkContents(contents, intent, installed, s.CheckPolicy)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(source, MaxBundleBytes+1))
	return bundle, err
}

// StageRequest is one bundle to stage.
type StageRequest struct {
	Name      string   // the stage's name: the request's UUID, or arm-<sequence>
	Source    *os.File // bundle.tar, opened by OpenBundle
	IntentRaw []byte
	Intent    Intent
	Installed Policy
	// CheckPolicy checks the bundle's own policy (CheckBundlePolicy on the host).
	CheckPolicy BundlePolicyCheck
}

// StageBundle copies the bundle into a new root-only stage (state/stage/<name>/bundle.tar) while hashing it, checks
// its size and SHA-256 against the intent (BUNDLE_INCOMPLETE, BUNDLE_INVALID), extracts it under the stage's bundle/,
// checks its contents, writes the intent's bytes to the stage's intent.json, and removes the stage's bundle.tar. A
// refused bundle leaves no stage. Everything the stage keeps is synced, so a converge cut off by a crash finds it
// whole.
func StageBundle(paths Paths, ids IDs, request StageRequest) (Bundle, error) {
	if !stageNamePattern.MatchString(request.Name) || request.Source == nil {
		return Bundle{}, refuse(CodeHostStateInvalid, bundleDetailStageName)
	}
	if err := ensureStageDir(paths, ids); err != nil {
		return Bundle{}, err
	}
	stage := paths.Stage(request.Name)
	if err := os.RemoveAll(stage); err != nil {
		return Bundle{}, refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	if err := stageMkdir(stage, 0o700); err != nil {
		return Bundle{}, refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	bundle, err := stageInto(stage, request)
	if err == nil && fsyncPath(paths.StageDir) != nil {
		err = refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	if err != nil {
		_ = os.RemoveAll(stage)
		return Bundle{}, err
	}
	return bundle, nil
}

// ensureStageDir creates state/stage/ root-only when it is missing and requires root's directory, not a link, that
// no one else may enter.
func ensureStageDir(paths Paths, ids IDs) error {
	if err := os.Mkdir(paths.StageDir, 0o700); err == nil {
		_ = os.Chmod(paths.StageDir, 0o700)
	}
	var stat unix.Stat_t
	if unix.Lstat(paths.StageDir, &stat) != nil || stat.Mode&unix.S_IFMT != unix.S_IFDIR ||
		int(stat.Uid) != ids.Root || stat.Mode&0o077 != 0 {
		return refuse(CodeHostStateInvalid, bundleDetailStageDir)
	}
	return nil
}

// stageInto fills a new, empty stage: the copy, its extraction and checks, the intent, then the copy is removed.
func stageInto(stage string, request StageRequest) (Bundle, error) {
	copyPath := filepath.Join(stage, stageTarName)
	if err := copyBundleFile(request.Source, copyPath, request.Intent); err != nil {
		return Bundle{}, err
	}
	bundle, err := extractStaged(stage, copyPath, request)
	if err != nil {
		return Bundle{}, err
	}
	if err := WriteAtomic(filepath.Join(stage, stageIntentName), request.IntentRaw, 0o600, -1, -1); err != nil {
		return Bundle{}, refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	if os.Remove(copyPath) != nil || fsyncTree(stage) != nil {
		return Bundle{}, refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	return bundle, nil
}

// copyBundleFile copies the daemon's bundle.tar into root's stage through copyBundle and syncs the copy.
func copyBundleFile(source *os.File, path string, intent Intent) error {
	out, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	defer out.Close()
	if err := copyBundle(source, out, intent); err != nil {
		return err
	}
	if err := out.Sync(); err != nil {
		return refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	return nil
}

// copyBundle copies at most bundle_bytes+1 bytes of source to out while hashing them: fewer than bundle_bytes is
// BUNDLE_INCOMPLETE and more BUNDLE_INVALID (both bundle_size, as verify answers them), another SHA-256 BUNDLE_INVALID
// (bundle_digest). Everything after this reads root's copy, never the daemon's file again.
func copyBundle(source io.Reader, out io.Writer, intent Intent) error {
	tracked := &tarSource{r: io.LimitReader(source, intent.BundleBytes+1)}
	digest := sha256.New()
	copied, err := io.Copy(io.MultiWriter(out, digest), tracked)
	switch {
	case tracked.err != nil:
		return refuse(CodeBundleIncomplete, DetailBundleSize)
	case err != nil:
		return refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	case copied < intent.BundleBytes:
		return refuse(CodeBundleIncomplete, DetailBundleSize)
	case copied > intent.BundleBytes:
		return refuse(CodeBundleInvalid, DetailBundleSize)
	case hex.EncodeToString(digest.Sum(nil)) != intent.BundleSHA256:
		return refuse(CodeBundleInvalid, DetailBundleDigest)
	}
	return nil
}

// extractStaged reads the stage's copy as a tar into the stage's bundle/ and checks its contents.
func extractStaged(stage, copyPath string, request StageRequest) (Bundle, error) {
	in, err := os.OpenFile(copyPath, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return Bundle{}, refuse(CodeBundleIncomplete, bundleDetailStageWrite)
	}
	defer in.Close()
	dir := filepath.Join(stage, stageBundleName)
	contents, err := readTar(in, stageSink{root: dir})
	if err != nil {
		return Bundle{}, err
	}
	bundle, err := checkContents(contents, request.Intent, request.Installed, request.CheckPolicy)
	if err != nil {
		return Bundle{}, err
	}
	bundle.Dir = dir
	return bundle, nil
}

// stageSink writes accepted entries under one stage's bundle/ directory: the stage is new and root-only and every
// name passed checkEntryName, so nothing lands outside it. StageBundle syncs what it wrote once the stage is accepted.
type stageSink struct {
	root string
}

func (s stageSink) Dir(rel string) error {
	return s.makeDirs(rel)
}

func (s stageSink) File(rel string, executable bool, r io.Reader) (string, error) {
	if err := s.makeDirs(bundleParent(rel)); err != nil {
		return "", err
	}
	out, err := os.OpenFile(filepath.Join(s.root, filepath.FromSlash(rel)),
		os.O_WRONLY|os.O_CREATE|os.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return "", err
	}
	defer out.Close()
	mode := os.FileMode(0o644)
	if executable {
		mode = 0o755
	}
	if err := out.Chmod(mode); err != nil {
		return "", err
	}
	digest := sha256.New()
	if _, err := io.Copy(io.MultiWriter(out, digest), r); err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

// makeDirs creates bundle/ and rel's directories below it, each 0755.
func (s stageSink) makeDirs(rel string) error {
	dir := s.root
	if err := stageMkdir(dir, 0o755); err != nil {
		return err
	}
	if rel == "" {
		return nil
	}
	for _, part := range strings.Split(rel, "/") {
		dir = filepath.Join(dir, part)
		if err := stageMkdir(dir, 0o755); err != nil {
			return err
		}
	}
	return nil
}

// stageMkdir creates dir with exactly mode, or accepts a directory (not a link) already there.
func stageMkdir(dir string, mode os.FileMode) error {
	err := os.Mkdir(dir, mode)
	if err == nil {
		return os.Chmod(dir, mode)
	}
	if info, statErr := os.Lstat(dir); errors.Is(err, os.ErrExist) && statErr == nil && info.IsDir() {
		return nil
	}
	return err
}

// fsyncTree syncs every file and directory under root, root included: once, after the stage is accepted, so a
// refused bundle costs no syncs.
func fsyncTree(root string) error {
	return filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() && !entry.Type().IsRegular() {
			return errStageChanged
		}
		return fsyncPath(path)
	})
}

// errStageChanged stops a re-hash at the first difference.
var errStageChanged = errors.New("stage changed")

// RehashStage checks a kept stage before a retained-stage rollback: manifest.json's SHA-256 is manifestSHA256 and
// every listed file has its listed digest, with no other file beside them. Gone or changed is STAGE_MISSING. The one
// extra a stage may hold is Python's byte-code cache: converge runs from the stage without -B, so the modules it
// imports leave __pycache__/*.pyc beside them.
func RehashStage(paths Paths, name, manifestSHA256 string) error {
	missing := refuse(CodeStageMissing, "")
	if !stageNamePattern.MatchString(name) {
		return missing
	}
	if info, err := os.Lstat(paths.Stage(name)); err != nil || !info.IsDir() {
		return missing
	}
	dir := filepath.Join(paths.Stage(name), stageBundleName)
	raw, err := readStageFile(filepath.Join(dir, bundleManifestName))
	if err != nil {
		return missing
	}
	if sum := sha256.Sum256(raw); hex.EncodeToString(sum[:]) != manifestSHA256 {
		return missing
	}
	manifest, err := parseManifest(raw)
	if err != nil {
		return missing
	}
	seen, err := rehashTree(dir, manifest.Files)
	if err != nil || seen != len(manifest.Files) {
		return missing
	}
	return nil
}

// readStageFile reads a stage's manifest: a regular file, not a link, within its cap.
func readStageFile(path string) ([]byte, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return nil, errStageChanged
	}
	raw, err := io.ReadAll(io.LimitReader(file, MaxManifestBytes+1))
	if err == nil && len(raw) > MaxManifestBytes {
		err = errStageChanged
	}
	return raw, err
}

// rehashTree walks a stage's bundle/ without following links and hashes every listed file; it counts the listed
// files it found and stops at a changed, unlisted or non-regular one.
func rehashTree(dir string, listed map[string]string) (int, error) {
	seen := 0
	err := filepath.WalkDir(dir, func(found string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, found)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		switch {
		case entry.IsDir() || rel == bundleManifestName:
			return nil
		case !entry.Type().IsRegular():
			return errStageChanged
		}
		want, ok := listed[rel]
		if !ok {
			if isByteCode(rel) {
				return nil
			}
			return errStageChanged
		}
		if digest, err := FileSHA256(found); err != nil || digest != want {
			return errStageChanged
		}
		seen++
		return nil
	})
	return seen, err
}

// isByteCode is a Python byte-code cache file: <dir>/__pycache__/<name>.pyc.
func isByteCode(rel string) bool {
	return strings.HasSuffix(rel, ".pyc") && path.Base(path.Dir(rel)) == "__pycache__"
}

// PruneStages removes every stage under state/stage/ but the named ones.
func PruneStages(paths Paths, keep ...string) error {
	entries, err := os.ReadDir(paths.StageDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return refuse(CodeHostStateInvalid, bundleDetailStagePrune)
	}
	kept := make(map[string]bool, len(keep))
	for _, name := range keep {
		if name != "" {
			kept[name] = true
		}
	}
	for _, entry := range entries {
		if kept[entry.Name()] {
			continue
		}
		if err := os.RemoveAll(filepath.Join(paths.StageDir, entry.Name())); err != nil {
			return refuse(CodeHostStateInvalid, bundleDetailStagePrune)
		}
	}
	return nil
}
