package main

import (
	"io"
	"os"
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
	// TODO(WP2): sha256 of r.
	return "", errNotImplemented
}

// tarContents is what one pass over the tar gathers for the content checks.
type tarContents struct {
	Files    map[string]string // path relative to bundle/ → SHA-256, every regular file but manifest.json
	Dirs     []string          // directories relative to bundle/
	Manifest []byte            // manifest.json (at most MaxManifestBytes); nil when absent
	Sequence []byte            // sequence.json (at most MaxSmallFile); nil when absent
	Policy   []byte            // trust-policy.json (at most MaxSmallFile); nil when absent
}

// readTar applies tar rules 1 to 3 to every entry (tar_format, entry_type, entry_path, entry_duplicate, entry_mode,
// entry_count, entry_size), passing accepted entries to sink, and gathers the contents the later rules check.
func readTar(r io.Reader, sink entrySink) (tarContents, error) {
	// TODO(WP2): archive/tar; checkEntryName; reject TypeSymlink, TypeLink, TypeChar, TypeBlock, TypeFifo,
	// TypeGNUSparse, TypeXGlobalHeader and anything else not TypeReg/TypeDir; tee manifest, sequence and policy.
	return tarContents{}, errNotImplemented
}

// checkEntryName is rule 2's path part: "bundle/" or "bundle/" plus a clean relative path, at most MaxPathParts
// components and MaxPathBytes bytes, no "." or ".." or empty component, no backslash or control character. It returns
// the path relative to bundle/.
func checkEntryName(name string, dir bool) (string, error) {
	// TODO(WP2)
	return "", errNotImplemented
}

// checkContents is rules 4 and 5 and T: the manifest against the files and directories seen, sequence.json and the
// bundle's policy against the intent and the installed policy.
func checkContents(contents tarContents, intent Intent, installed Policy, checkPolicy BundlePolicyCheck) (Bundle,
	error,
) {
	// TODO(WP2)
	return Bundle{}, errNotImplemented
}

// ComputeTarget is T: the SHA-256 of the canonical JSON object mapping each TargetComponents path to its digest. A
// missing component is BUNDLE_INVALID (target_component_missing).
func ComputeTarget(files map[string]string) (string, error) {
	// TODO(WP2)
	return "", errNotImplemented
}

// tarScanner is the read-only BundleScanner (verify).
type tarScanner struct {
	CheckPolicy BundlePolicyCheck
}

// Scan reads the tar once through discardSink and checks its contents; it never writes.
func (s tarScanner) Scan(tar io.Reader, intent Intent, installed Policy) (Bundle, error) {
	// TODO(WP2)
	return Bundle{}, errNotImplemented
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
// refused bundle leaves no stage.
func StageBundle(paths Paths, ids IDs, request StageRequest) (Bundle, error) {
	// TODO(WP2)
	return Bundle{}, errNotImplemented
}

// RehashStage checks a kept stage before a retained-stage rollback: manifest.json's SHA-256 is manifestSHA256 and
// every listed file has its listed digest. Gone or changed is STAGE_MISSING.
func RehashStage(paths Paths, name, manifestSHA256 string) error {
	// TODO(WP2)
	return errNotImplemented
}

// PruneStages removes every stage under state/stage/ but the named ones.
func PruneStages(paths Paths, keep ...string) error {
	// TODO(WP2)
	return errNotImplemented
}
