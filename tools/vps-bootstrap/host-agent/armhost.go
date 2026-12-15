package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// What the arm reads: the image's own files and the host's facts (contract "Arm").

// ArmImage is the image's bundle as the arm uses it.
type ArmImage struct {
	Bundle    Bundle      // the image's bundle, checked like a request's (ARM_BUNDLE_INVALID)
	Baseline  ArmBaseline // bundle/arm-baseline.json
	Policy    Policy      // bundle/trust-policy.json
	Agent     string      // SHA-256 of bundle/installer/host-agent
	Units     map[string]string
	Config    ArmConfig // from the manifest's profile
	SourceSHA string
	Epoch     int64
	Sequence  int64

	Dir            string            // the image's bundle/ directory
	Intent         Intent            // what the image's bundle stands for: its sequence and its tar's size and digest
	Files          map[string]string // the manifest's files: path relative to bundle/ → SHA-256
	ManifestSHA256 string
	PolicySHA256   string
}

// HostFacts are the host's state the arm decides on. Digests are "" for an absent file.
type HostFacts struct {
	Marker          string // "absent", "present" or "invalid"
	OSRelease       string // "ubuntu-24.04" or what the host says
	NodeName        string // the K3s configuration's node-name
	CompletionValid bool
	BootstrapValid  bool
	ConvergeState   bool
	Config          ArmConfig         // what the host shows
	Files           map[string]string // category → SHA-256
	Agent           string            // SHA-256 of the installed agent
	Installed       *Installed
	Armed           *ArmMarker
	AgentState      *AgentState // nil when absent or invalid
	AgentStateBad   bool
	ConvergeMarker  *Point

	CompletionSHA256 string // the completion marker's SHA-256 when it is valid
	InstallSourceSHA string // the install's commit, from .bootstrap-state.json when it is valid
}

// The marker's states.
const (
	MarkerAbsent  = "absent"
	MarkerPresent = "present"
	MarkerInvalid = "invalid"
)

// digestUnreadable stands in HostFacts for a category path that is there but is not a regular file: the arm can
// neither hash nor accept it, and a refusal names it without a digest.
const digestUnreadable = "unreadable"

// SupportedOS is the only release a first arm accepts.
const SupportedOS = "ubuntu-24.04"

// armCategory is one host file a converge may replace, as a first arm checks it (fixtures/arm-cases.json
// "categories"): a Required file must be there, and only a Public file's digest (a rendering of a public template or
// a pinned binary) may be named in a refusal.
type armCategory struct {
	Required bool
	Public   bool
}

var armCategories = map[string]armCategory{
	CategoryAgentBinary:     {Required: false, Public: true},
	CategoryConnectorCopy:   {Required: true, Public: true},
	CategoryK3sBinary:       {Required: true, Public: true},
	CategoryK3sConfig:       {Required: true, Public: false},
	CategoryK3sUnit:         {Required: true, Public: true},
	CategoryLegacyUnit:      {Required: false, Public: true},
	CategoryObserverProfile: {Required: false, Public: true},
	CategorySlotUnit:        {Required: false, Public: true},
	CategoryUpgradePathUnit: {Required: false, Public: true},
	CategoryUpgradeService:  {Required: false, Public: true},
}

// armUnverified are the profile's configuration fields the host does not show, so no arm can check them.
var armUnverified = []string{"fleet_host", "repository", "runtime_host"}

// The image's files the arm reads besides the components it installs.
const (
	imageManifest = "manifest.json"
	imageSequence = "sequence.json"
	imagePolicy   = "trust-policy.json"
	imageBaseline = "arm-baseline.json"
	imageAgent    = "installer/host-agent"
)

// imageUnits are the agent's units as the image carries them, by unit name.
var imageUnits = map[string]string{
	PathUnit:    "units/" + PathUnit,
	ServiceUnit: "units/" + ServiceUnit,
	RecoverUnit: "units/" + RecoverUnit,
}

// Limits on the host files the arm reads.
const (
	maxHostText    = 64 << 10
	maxPodLogNames = 4096
)

// errImageScanned stops the image's tar writer once the scan has read what it needs.
var errImageScanned = errors.New("image scanned")

// ArmCategoryPaths maps each arm category to its file on the host.
func ArmCategoryPaths(host Paths) map[string]string {
	return map[string]string{
		CategoryAgentBinary:     host.AgentBinary,
		CategoryConnectorCopy:   filepath.Join(host.ConnectorBase, "cloudflared"),
		CategoryK3sBinary:       filepath.Join(host.Root, "usr", "local", "bin", "k3s"),
		CategoryK3sConfig:       host.K3sConfig,
		CategoryK3sUnit:         filepath.Join(host.SystemdDir, "k3s.service"),
		CategoryLegacyUnit:      filepath.Join(host.SystemdDir, "cloudflared-platform.service"),
		CategoryObserverProfile: filepath.Join(host.AppArmorDir, "personal-cloud-systemd-observer-v1"),
		CategorySlotUnit:        filepath.Join(host.SystemdDir, "cloudflared-platform@.service"),
		CategoryUpgradePathUnit: filepath.Join(host.SystemdDir, "cloudflared-platform-upgrade.path"),
		CategoryUpgradeService:  filepath.Join(host.SystemdDir, "cloudflared-platform-upgrade.service"),
	}
}

// ReadArmImage reads and checks the image under dir: the bundle rules through a scan of its files (ARM_BUNDLE_INVALID),
// arm-baseline.json and the units.
func ReadArmImage(dir string) (ArmImage, error) {
	return readArmImage(dir, tarScanner{CheckPolicy: CheckBundlePolicy})
}

// readArmImage is ReadArmImage with its scanner. The image's tree is written as one tar (fixed order and header
// fields, so twice the same) and scanned as a request's bundle is, with the image's own trust policy as the installed
// one; the intent the image stands for is its own sequence.json with that tar's size and digest. What the arm read
// before the scan (the sequence, the policy, the baseline and the manifest) must be what the scan checked.
func readArmImage(dir string, scanner BundleScanner) (ArmImage, error) {
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return ArmImage{}, refuse(CodeArmBundleInvalid, DetailManifestMissing)
	}
	image := ArmImage{Dir: resolved}
	read := map[string]string{} // what the arm read before the scan: path below bundle/ → SHA-256
	sequence, err := readImageSequence(resolved, read)
	if err != nil {
		return image, err
	}
	policyRaw, _, err := readImageFile(resolved, imagePolicy, MaxSmallFile)
	if err == nil {
		read[imagePolicy] = armDigest(policyRaw)
		image.Policy, err = ParsePolicy(policyRaw)
	}
	if err != nil {
		return image, refuse(CodeArmBundleInvalid, DetailPolicyInvalid)
	}
	manifest, manifestSHA, err := readImageManifest(resolved, sequence)
	if err != nil {
		return image, err
	}
	if image.Baseline, err = readImageBaseline(resolved, read); err != nil {
		return image, err
	}
	image.Intent = Intent{
		Epoch: sequence.Epoch, RepositoryID: image.Policy.RepositoryID, SchemaVersion: 1,
		Sequence: sequence.Sequence, SourceSHA: sequence.SourceSHA,
	}
	if err := scanImage(resolved, scanner, &image); err != nil {
		return image, err
	}
	image.Epoch, image.Sequence, image.SourceSHA = sequence.Epoch, sequence.Sequence, sequence.SourceSHA
	image.Files, image.ManifestSHA256 = manifest.Files, manifestSHA
	image.Config = ArmConfig{
		Namespace: manifest.Profile.Namespace, NodeKey: manifest.Profile.ObserverNodeKey,
		StateRoot: manifest.Profile.StateRoot,
	}
	if image.Bundle.ManifestSHA256 != manifestSHA {
		return image, refuse(CodeArmBundleInvalid, DetailEntryDigest)
	}
	for rel, digest := range read {
		if manifest.Files[rel] != digest {
			return image, refuse(CodeArmBundleInvalid, DetailEntryDigest)
		}
	}
	return image, imageComponents(&image)
}

// readImageSequence reads bundle/sequence.json: exactly its four keys, this protocol, positive integers and a commit.
func readImageSequence(dir string, read map[string]string) (Sequence, error) {
	var sequence Sequence
	raw, _, err := readImageFile(dir, imageSequence, MaxSmallFile)
	if err != nil || decodeOne(raw, &sequence, true) != nil || sequence.Protocol != Protocol ||
		sequence.Epoch < 1 || sequence.Sequence < 1 || sequence.Epoch > MaxSafeInteger ||
		sequence.Sequence > MaxSafeInteger || !sourcePattern.MatchString(sequence.SourceSHA) {
		return Sequence{}, refuse(CodeArmBundleInvalid, DetailSequenceInvalid)
	}
	read[imageSequence] = armDigest(raw)
	return sequence, nil
}

// profilePattern is a namespace or node key the bundle's profile may name; stateRootPattern its state root (the
// installer's own rules).
var (
	profilePattern   = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
	stateRootPattern = regexp.MustCompile(`^/(srv|var/lib)/[a-z][a-z0-9-]{0,62}$`)
)

// readImageManifest reads bundle/manifest.json as the arm needs it: schema 1, the sequence's commit, the files and
// the profile fields the host shows. The scan checks the files themselves.
func readImageManifest(dir string, sequence Sequence) (Manifest, string, error) {
	var manifest Manifest
	raw, _, err := readImageFile(dir, imageManifest, MaxManifestBytes)
	if err != nil {
		return manifest, "", refuse(CodeArmBundleInvalid, DetailManifestMissing)
	}
	profile := &manifest.Profile
	if decodeOne(raw, &manifest, false) != nil || manifest.SchemaVersion != 1 || manifest.Files == nil ||
		!profilePattern.MatchString(profile.Namespace) || !profilePattern.MatchString(profile.ObserverNodeKey) ||
		!stateRootPattern.MatchString(profile.StateRoot) {
		return manifest, "", refuse(CodeArmBundleInvalid, DetailManifestInvalid)
	}
	if manifest.SourceSHA != sequence.SourceSHA {
		return manifest, "", refuse(CodeArmBundleInvalid, "manifest_source_sha")
	}
	return manifest, armDigest(raw), nil
}

// readImageBaseline reads bundle/arm-baseline.json strictly: this protocol, schema 1, and for every category but the
// agent's (installed.json tracks the agent) a list of digests.
func readImageBaseline(dir string, read map[string]string) (ArmBaseline, error) {
	var baseline ArmBaseline
	invalid := refuse(CodeArmBundleInvalid, "arm_baseline")
	raw, _, err := readImageFile(dir, imageBaseline, MaxSmallFile)
	if err != nil || decodeOne(raw, &baseline, true) != nil || baseline.Protocol != Protocol ||
		baseline.SchemaVersion != 1 || len(baseline.Accepted) != len(armCategories)-1 {
		return ArmBaseline{}, invalid
	}
	for category, digests := range baseline.Accepted {
		if _, known := armCategories[category]; !known || category == CategoryAgentBinary || digests == nil {
			return ArmBaseline{}, invalid
		}
		for _, digest := range digests {
			if !sha256Pattern.MatchString(digest) {
				return ArmBaseline{}, invalid
			}
		}
	}
	read[imageBaseline] = armDigest(raw)
	return baseline, nil
}

// imageComponents takes the digests of what the arm installs from the manifest; each must be listed.
func imageComponents(image *ArmImage) error {
	image.Units = map[string]string{}
	for unit, rel := range imageUnits {
		image.Units[unit] = image.Files[rel]
	}
	image.Agent, image.PolicySHA256 = image.Files[imageAgent], image.Files[imagePolicy]
	for _, digest := range []string{
		image.Agent, image.PolicySHA256, image.Files[imageBaseline], image.Files[imageSequence],
		image.Units[PathUnit], image.Units[ServiceUnit], image.Units[RecoverUnit],
	} {
		if !sha256Pattern.MatchString(digest) {
			return refuse(CodeArmBundleInvalid, DetailEntryMissing)
		}
	}
	return nil
}

// scanImage writes the image's tar once into the scanner while hashing it, and sets the image's bundle and its
// intent's size and digest: the digest is of exactly the bytes the scan checked. A refusal of the walk itself (a
// file of another type, too many entries) is its own; any other is ARM_BUNDLE_INVALID with the scan's detail.
func scanImage(dir string, scanner BundleScanner, image *ArmImage) error {
	reader, writer := io.Pipe()
	digest, counter := sha256.New(), &armCounter{}
	written := make(chan error, 1)
	go func() {
		err := writeImageTar(dir, io.MultiWriter(writer, digest, counter))
		_ = writer.CloseWithError(err)
		written <- err
	}()
	bundle, err := scanner.Scan(reader, image.Intent, image.Policy)
	_ = reader.CloseWithError(errImageScanned)
	writeErr := <-written
	var coded *codeError
	switch {
	case errors.As(writeErr, &coded):
		return writeErr
	case err != nil:
		code, detail := codeOf(err)
		if detail == "" {
			detail = code
		}
		return refuse(CodeArmBundleInvalid, detail)
	case writeErr != nil: // the scan stopped before the tar's end
		return refuse(CodeArmBundleInvalid, DetailTarFormat)
	}
	image.Bundle = bundle
	image.Intent.BundleSHA256, image.Intent.BundleBytes = hex.EncodeToString(digest.Sum(nil)), counter.n
	return nil
}

// armCounter counts what passes through it.
type armCounter struct{ n int64 }

func (c *armCounter) Write(p []byte) (int, error) {
	c.n += int64(len(p))
	return len(p), nil
}

// imageEpoch is every entry's time, so the same tree always gives the same tar.
var imageEpoch = time.Unix(0, 0)

// writeImageTar writes dir as the bundle's tar: "bundle/" and every entry below it in lexical order, owner 0, one
// fixed time, files with their permission bits (set-id and sticky bits kept, so the scan refuses them) and links as
// links (so the scan refuses them). Anything else, too many entries or too many bytes is ARM_BUNDLE_INVALID; an error
// of out is returned as it is.
func writeImageTar(dir string, out io.Writer) error {
	tw := tar.NewWriter(out)
	entries, total := 0, int64(0)
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return refuse(CodeArmBundleInvalid, DetailTarFormat)
		}
		if entries++; entries > MaxTarEntries {
			return refuse(CodeArmBundleInvalid, DetailEntryCount)
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return refuse(CodeArmBundleInvalid, DetailEntryPath)
		}
		name := BundlePrefix
		if rel != "." {
			name += filepath.ToSlash(rel)
		}
		size, err := writeImageEntry(tw, path, name, entry)
		if total += size; err == nil && total > MaxBundleBytes {
			return refuse(CodeArmBundleInvalid, DetailBundleSize)
		}
		return err
	})
	if err != nil {
		return err
	}
	return tw.Close()
}

// writeImageEntry writes one entry and gives the bytes of content it wrote.
func writeImageEntry(tw *tar.Writer, path, name string, entry fs.DirEntry) (int64, error) {
	header := &tar.Header{Name: name, ModTime: imageEpoch, Mode: 0o755}
	switch entry.Type() {
	case fs.ModeDir:
		header.Typeflag = tar.TypeDir
		if name != BundlePrefix {
			header.Name += "/"
		}
		return 0, tw.WriteHeader(header)
	case fs.ModeSymlink:
		target, err := os.Readlink(path)
		if err != nil {
			return 0, refuse(CodeArmBundleInvalid, DetailEntryType)
		}
		header.Typeflag, header.Linkname, header.Mode = tar.TypeSymlink, target, 0o777
		return 0, tw.WriteHeader(header)
	case 0:
		return writeImageFile(tw, path, header)
	}
	return 0, refuse(CodeArmBundleInvalid, DetailEntryType)
}

// writeImageFile writes one regular file's header and exactly its bytes.
func writeImageFile(tw *tar.Writer, path string, header *tar.Header) (int64, error) {
	file, info, err := openImageFile(path)
	if err != nil {
		return 0, err
	}
	defer file.Close()
	if info.Size() > MaxTarFileBytes {
		return 0, refuse(CodeArmBundleInvalid, DetailEntrySize)
	}
	header.Typeflag, header.Size, header.Mode = tar.TypeReg, info.Size(), imageTarMode(info.Mode())
	if err := tw.WriteHeader(header); err != nil {
		return 0, err
	}
	if _, err := io.CopyN(tw, file, info.Size()); errors.Is(err, io.EOF) {
		return 0, refuse(CodeArmBundleInvalid, DetailEntrySize) // the file shrank while it was read
	} else if err != nil {
		return 0, err
	}
	return info.Size(), nil
}

// imageTarMode is a file mode as a tar header holds it.
func imageTarMode(mode os.FileMode) int64 {
	bits := int64(mode.Perm())
	for flag, bit := range map[os.FileMode]int64{os.ModeSetuid: 0o4000, os.ModeSetgid: 0o2000, os.ModeSticky: 0o1000} {
		if mode&flag != 0 {
			bits |= bit
		}
	}
	return bits
}

// openImageFile opens one of the image's files without following a link and requires a regular file.
func openImageFile(path string) (*os.File, os.FileInfo, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, refuse(CodeArmBundleInvalid, DetailEntryType)
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		file.Close()
		return nil, nil, refuse(CodeArmBundleInvalid, DetailEntryType)
	}
	return file, info, nil
}

// readImageFile reads rel under the image's bundle/ directory, at most limit bytes, and gives its mode.
func readImageFile(dir, rel string, limit int64) ([]byte, os.FileMode, error) {
	file, info, err := openImageFile(filepath.Join(dir, filepath.FromSlash(rel)))
	if err != nil {
		return nil, 0, err
	}
	defer file.Close()
	if info.Size() > limit {
		return nil, 0, refuse(CodeArmBundleInvalid, DetailEntrySize)
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(raw)) != info.Size() {
		return nil, 0, refuse(CodeArmBundleInvalid, DetailEntrySize)
	}
	return raw, info.Mode(), nil
}

// verifiedImageFile reads one listed file of the image and requires its listed digest (manifest.json: the digest the
// arm read it with), so what the arm installs is what the scan checked.
func verifiedImageFile(image ArmImage, rel string) ([]byte, os.FileMode, error) {
	want := image.Files[rel]
	if rel == imageManifest {
		want = image.ManifestSHA256
	}
	raw, mode, err := readImageFile(image.Dir, rel, MaxTarFileBytes)
	if err != nil {
		return nil, 0, err
	}
	if want == "" || armDigest(raw) != want {
		return nil, 0, refuse(CodeArmBundleInvalid, DetailEntryDigest)
	}
	return raw, mode, nil
}

// armDigest is the lowercase hex SHA-256 of raw.
func armDigest(raw []byte) string {
	digest := sha256.Sum256(raw)
	return hex.EncodeToString(digest[:])
}

// ReadHostFacts reads the host's facts under host's root; stateRoot comes from the image's profile.
func ReadHostFacts(host Paths, ids IDs, stateRoot string) (HostFacts, error) {
	facts := HostFacts{
		Marker:        readMarkerState(host, ids),
		OSRelease:     readOSRelease(host),
		NodeName:      readNodeName(host.K3sConfig),
		ConvergeState: armExists(host.ConvergeState),
		Files:         map[string]string{},
	}
	if raw, ok := readPrivateRootFile(host.Completion, ids, MaxSmallFile); ok && validCompletion(raw) {
		facts.CompletionValid, facts.CompletionSHA256 = true, armDigest(raw)
	}
	if stateRootPattern.MatchString(stateRoot) {
		bootstrap := filepath.Join(host.Root, stateRoot, ".bootstrap-state.json")
		if raw, ok := readPrivateRootFile(bootstrap, ids, MaxSmallFile); ok {
			facts.InstallSourceSHA, facts.BootstrapValid = validBootstrapState(raw)
		}
	}
	facts.Config = ArmConfig{Namespace: readPlatformNamespace(host), NodeKey: facts.NodeName}
	if facts.BootstrapValid {
		facts.Config.StateRoot = stateRoot
	}
	for category, path := range ArmCategoryPaths(host) {
		facts.Files[category] = hostDigest(path)
	}
	facts.Agent = facts.Files[CategoryAgentBinary]
	delete(facts.Files, CategoryAgentBinary)
	return facts, readHostRecords(&facts, host, ids)
}

// readHostRecords reads root's records: installed.json, armed.json and the converge marker must parse when they are
// there (ARM_HOST_STATE_INVALID); an agent.json that does not is the HOST_STATE_INVALID an arm rebuilds.
func readHostRecords(facts *HostFacts, host Paths, ids IDs) error {
	if armExists(host.Installed) {
		installed, err := LoadInstalled(host, ids)
		if err != nil {
			return refuse(CodeArmHostStateInvalid, "installed")
		}
		facts.Installed = &installed
	}
	if armExists(host.Armed) {
		armed, err := LoadArmMarker(host, ids)
		if err != nil {
			return refuse(CodeArmHostStateInvalid, "armed")
		}
		facts.Armed = &armed
	}
	if armExists(host.AgentState) {
		state, err := LoadState(host, ids)
		if err != nil {
			facts.AgentStateBad = true
		} else {
			facts.AgentState = &state
		}
	}
	marker, err := readConvergeMarker(host, ids)
	facts.ConvergeMarker = marker
	return err
}

// readMarkerState is status/protocol: absent, exactly the protocol line in root's file, or anything else.
func readMarkerState(host Paths, ids IDs) string {
	if !armExists(host.Marker) {
		return MarkerAbsent
	}
	raw, err := readRootFile(host.Marker, ids, int64(len(Protocol))+1)
	if err != nil || string(raw) != Protocol+"\n" {
		return MarkerInvalid
	}
	return MarkerPresent
}

// readConvergeMarker is the converge marker's (epoch, sequence), which converge v2 records beside the builds it put
// in place; a marker without them (an earlier converge's) names no floor. Root's file that does not parse is
// ARM_HOST_STATE_INVALID.
func readConvergeMarker(host Paths, ids IDs) (*Point, error) {
	if !armExists(host.ConvergeMark) {
		return nil, nil
	}
	raw, err := readRootFile(host.ConvergeMark, ids, MaxSmallFile)
	var marker struct {
		Epoch     *int64 `json:"epoch"`
		Sequence  *int64 `json:"sequence"`
		SourceSHA string `json:"source_sha"`
	}
	if err != nil || decodeOne(raw, &marker, false) != nil {
		return nil, refuse(CodeArmHostStateInvalid, "converge_marker")
	}
	if marker.Epoch == nil || marker.Sequence == nil || *marker.Epoch < 1 || *marker.Sequence < 1 {
		return nil, nil
	}
	return &Point{Epoch: *marker.Epoch, Sequence: *marker.Sequence, SourceSHA: marker.SourceSHA}, nil
}

// validCompletion is the install's completion marker in schema 1: exactly its schema and the install's bundle.
func validCompletion(raw []byte) bool {
	var marker struct {
		BundleSHA256  string `json:"bundle_sha256"`
		SchemaVersion int64  `json:"schema_version"`
	}
	return decodeOne(raw, &marker, true) == nil && marker.SchemaVersion == 1 &&
		sha256Pattern.MatchString(marker.BundleSHA256)
}

// validBootstrapState is the state root's .bootstrap-state.json in schema 1, and the install's commit it names.
func validBootstrapState(raw []byte) (string, bool) {
	var state struct {
		SchemaVersion int64  `json:"schema_version"`
		SourceSHA     string `json:"source_sha"`
	}
	if decodeOne(raw, &state, true) != nil || state.SchemaVersion != 1 || !sourcePattern.MatchString(state.SourceSHA) {
		return "", false
	}
	return state.SourceSHA, true
}

// readPrivateRootFile reads one of root's private files: regular, not a link, owned by ids.Root, mode exactly 0600,
// at most limit bytes. Anything else reads as not there.
func readPrivateRootFile(path string, ids IDs, limit int64) ([]byte, bool) {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode()&^os.ModeType != 0o600 || armOwner(info) != ids.Root ||
		info.Size() > limit {
		return nil, false
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	return raw, err == nil && int64(len(raw)) <= limit
}

// armOwner is a file's owner, or -1 when the system does not say.
func armOwner(info os.FileInfo) int {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return int(stat.Uid)
	}
	return -1
}

// readHostText reads a small host file that need not be root's, without following a link.
func readHostText(path string) ([]byte, bool) {
	file, err := os.OpenFile(path, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() || info.Size() > maxHostText {
		return nil, false
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxHostText+1))
	return raw, err == nil && len(raw) <= maxHostText
}

// readOSRelease is "<ID>-<VERSION_ID>" from os-release(5): /etc/os-release (usually a relative link into /usr/lib)
// when it is there, else /usr/lib/os-release. A link is followed only within the host's root; anything unreadable
// is "".
func readOSRelease(host Paths) string {
	path := host.OSRelease
	if !armExists(path) {
		path = filepath.Join(host.Root, "usr", "lib", "os-release")
	}
	resolved, ok := resolveInRoot(host.Root, path)
	if !ok {
		return ""
	}
	raw, ok := readHostText(resolved)
	if !ok {
		return ""
	}
	fields := parseOSRelease(raw)
	if fields["ID"] == "" || fields["VERSION_ID"] == "" {
		return ""
	}
	return fields["ID"] + "-" + fields["VERSION_ID"]
}

// resolveInRoot follows up to eight links at path, reading an absolute target as under root; a target that leaves
// root is refused.
func resolveInRoot(root, path string) (string, bool) {
	for range 8 {
		info, err := os.Lstat(path)
		if err != nil {
			return "", false
		}
		if info.Mode()&os.ModeSymlink == 0 {
			return path, true
		}
		target, err := os.Readlink(path)
		if err != nil {
			return "", false
		}
		if filepath.IsAbs(target) {
			path = filepath.Join(root, target)
		} else {
			path = filepath.Join(filepath.Dir(path), target)
		}
		if rel, err := filepath.Rel(root, path); err != nil || rel == ".." || strings.HasPrefix(rel, "../") {
			return "", false
		}
	}
	return "", false
}

// parseOSRelease reads KEY=VALUE lines, unquoting a value in double or single quotes.
func parseOSRelease(raw []byte) map[string]string {
	fields := map[string]string{}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		key, value, ok := strings.Cut(strings.TrimSpace(scanner.Text()), "=")
		if !ok || strings.HasPrefix(key, "#") {
			continue
		}
		if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
			value = value[1 : len(value)-1]
		}
		fields[key] = value
	}
	return fields
}

// readNodeName is the K3s configuration's node-name: the install writes the file as JSON (a YAML document), and a
// plain "node-name: value" line is read too.
func readNodeName(path string) string {
	raw, ok := readHostText(path)
	if !ok {
		return ""
	}
	var config map[string]any
	if json.Unmarshal(raw, &config) == nil {
		name, _ := config["node-name"].(string)
		return name
	}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		if value, ok := strings.CutPrefix(scanner.Text(), "node-name:"); ok {
			return strings.Trim(strings.TrimSpace(value), `"'`)
		}
	}
	return ""
}

// platformPod starts the pod names of the platform runtime (its Deployment), after the namespace and "_".
const platformPod = "_platform-runtime-"

// readPlatformNamespace is the namespace the host runs the platform runtime in, as the kubelet's pod log directories
// (/var/log/pods/<namespace>_<pod>_<uid>) show it: "" unless exactly one namespace runs it.
func readPlatformNamespace(host Paths) string {
	dir, err := os.Open(filepath.Join(host.Root, "var", "log", "pods"))
	if err != nil {
		return ""
	}
	defer dir.Close()
	names, _ := dir.Readdirnames(maxPodLogNames)
	found := ""
	for _, name := range names {
		index := strings.Index(name, platformPod)
		if index <= 0 || !profilePattern.MatchString(name[:index]) {
			continue
		}
		if found != "" && found != name[:index] {
			return ""
		}
		found = name[:index]
	}
	return found
}

// hostDigest is a category file's SHA-256: "" when it is not there, digestUnreadable when it is not a regular file.
func hostDigest(path string) string {
	if !armExists(path) {
		return ""
	}
	digest, err := FileSHA256(path)
	if err != nil {
		return digestUnreadable
	}
	return digest
}

// armExists reports whether anything (a link too) is at path.
func armExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}
