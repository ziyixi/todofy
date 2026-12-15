package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// verifyTestClock is a Clock fixed at now.
type verifyTestClock struct{ now time.Time }

func (c verifyTestClock) Now() time.Time                     { return c.now }
func (verifyTestClock) After(time.Duration) <-chan time.Time { return make(chan time.Time) }

// verifyTestScanner is a BundleScanner that reads read bytes of the tar (all of them when read is negative, into
// got when set) and answers bundle or err, recording the intent and policy it was given.
type verifyTestScanner struct {
	read   int64
	bundle Bundle
	err    error
	got    *bytes.Buffer
	seen   *[]Policy
}

func (s verifyTestScanner) Scan(r io.Reader, intent Intent, installed Policy) (Bundle, error) {
	sink := io.Discard
	if s.got != nil {
		sink = s.got
	}
	if s.read < 0 {
		_, _ = io.Copy(sink, r)
	} else {
		_, _ = io.CopyN(sink, r, s.read)
	}
	if s.seen != nil {
		*s.seen = append(*s.seen, installed)
	}
	if intent.BundleBytes == 0 {
		return Bundle{}, refuse(CodeHostStateInvalid, "no_intent")
	}
	return s.bundle, s.err
}

// verifyFixture is a request verify accepts: the fixtures' accept_push token signed again (test-only key) for an
// intent naming a small synthetic bundle, written as files under dir with refused variants beside them.
type verifyFixture struct {
	dir    string
	intent []byte
	bundle []byte
	now    time.Time
	jwks   []byte
}

// newVerifyFixture writes policy.json, intent.json, token and bundle.tar and their variants.
func newVerifyFixture(t *testing.T) verifyFixture {
	t.Helper()
	file := tokenFixture(t)
	var push tokenCase
	for _, tc := range file.Cases {
		if tc.Name == "accept_push" {
			push = tc
		}
	}
	bundle := bytes.Repeat([]byte("synthetic bundle\n"), 600)
	digest := sha256.Sum256(bundle)
	intent, err := ParseIntent([]byte(push.Intent))
	if err != nil {
		t.Fatal(err)
	}
	intent.BundleBytes, intent.BundleSHA256 = int64(len(bundle)), hex.EncodeToString(digest[:])
	raw := CanonicalIntent(intent)
	payload := strings.Replace(push.Payload, Audience([]byte(push.Intent)), Audience(raw), 1)
	encode := base64.RawURLEncoding.EncodeToString
	input := encode([]byte(push.Header)) + "." + encode([]byte(payload))
	signature := signInput(t, testSigningKey(t), input)
	token := input + "." + encode(signature)
	signature[0] ^= 0x01
	other := bytes.Clone(bundle)
	other[0] ^= 0x01
	fixture := verifyFixture{
		dir: t.TempDir(), intent: raw, bundle: bundle, now: time.Unix(file.Now, 0).UTC(),
		jwks: fixtureBytes(t, file.JWKS),
	}
	for name, data := range map[string][]byte{
		"policy.json":         fixtureBytes(t, "policy-production-test.json"),
		"policy-drill.json":   fixtureBytes(t, "policy-drill-test.json"),
		"policy-invalid.json": []byte("{}"),
		"intent.json":         raw,
		"intent-newline.json": append(bytes.Clone(raw), '\n'),
		"token":               []byte(token),
		"token-flipped":       []byte(input + "." + encode(signature)),
		"bundle.tar":          bundle,
		"bundle-short.tar":    bundle[:len(bundle)-1],
		"bundle-long.tar":     append(bytes.Clone(bundle), 0),
		"bundle-other.tar":    other,
	} {
		if err := os.WriteFile(filepath.Join(fixture.dir, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return fixture
}

// args is verify's arguments for these four files ("-" stays standard input).
func (f verifyFixture) args(policy, intent, token, bundle string) []string {
	path := func(name string) string {
		if name == "-" {
			return name
		}
		return filepath.Join(f.dir, name)
	}
	return []string{
		"--policy", path(policy), "--intent", path(intent), "--token", path(token), "--bundle", path(bundle),
	}
}

// verifyCommandCase is one run of cmdVerify and what it must answer.
type verifyCommandCase struct {
	name    string
	args    []string
	stdin   string // a fixture file to feed on standard input
	scanner verifyTestScanner
	keys    KeyFetcher
	clock   Clock
	want    want
	exit    int
}

// verifyCommandCases are TestVerifyCommand's runs that print a result.
func verifyCommandCases(f verifyFixture, scanner verifyTestScanner) []verifyCommandCase {
	keys := jwksFixtureFetcher{body: f.jwks}
	clock := verifyTestClock{now: f.now}
	plain := f.args("policy.json", "intent.json", "token", "bundle.tar")
	refusing := scanner
	refusing.read, refusing.err = 10, refuse(CodeBundleInvalid, DetailTarFormat)
	otherSource := scanner
	otherSource.bundle.Manifest.SourceSHA = strings.Repeat("0", 40)
	verified := want{Code: CodeVerified}
	return []verifyCommandCase{
		{"verified", plain, "", scanner, keys, clock, verified, exitOK},
		{"policy_stdin", f.args("-", "intent.json", "token", "bundle.tar"), "policy.json", scanner, keys, clock,
			verified, exitOK},
		{"intent_stdin", f.args("policy.json", "-", "token", "bundle.tar"), "intent.json", scanner, keys, clock,
			verified, exitOK},
		{"token_stdin", f.args("policy.json", "intent.json", "-", "bundle.tar"), "token", scanner, keys, clock,
			verified, exitOK},
		{"bundle_stdin", f.args("policy.json", "intent.json", "token", "-"), "bundle.tar", scanner, keys, clock,
			verified, exitOK},
		{"policy_invalid", f.args("policy-invalid.json", "intent.json", "token", "bundle.tar"), "", scanner, keys,
			clock, want{CodePolicyInvalid, DetailPolicy}, exitRefused},
		{"intent_newline", f.args("policy.json", "intent-newline.json", "token", "bundle.tar"), "", scanner, keys,
			clock, want{CodeIntentInvalid, DetailIntent}, exitRefused},
		{"signature", f.args("policy.json", "intent.json", "token-flipped", "bundle.tar"), "", scanner, keys, clock,
			want{CodeIntentInvalid, DetailSignature}, exitRefused},
		{"drill_policy", f.args("policy-drill.json", "intent.json", "token", "bundle.tar"), "", scanner, keys, clock,
			want{CodeIntentInvalid, "job_workflow_ref"}, exitRefused},
		{"clock_behind", plain, "", scanner, keys, verifyTestClock{now: f.now.Add(-time.Hour)},
			want{CodeIntentInvalid, DetailIAT}, exitRefused},
		{"keys_unavailable", plain, "", scanner, jwksFixtureFetcher{err: refuse(CodeKeysUnavailable, DetailFetch)},
			clock, want{CodeKeysUnavailable, DetailFetch}, exitRetryable},
		{"bundle_short", f.args("policy.json", "intent.json", "token", "bundle-short.tar"), "", scanner, keys, clock,
			want{CodeBundleIncomplete, DetailBundleSize}, exitRetryable},
		{"bundle_long", f.args("policy.json", "intent.json", "token", "bundle-long.tar"), "", scanner, keys, clock,
			want{CodeBundleInvalid, DetailBundleSize}, exitRefused},
		{"bundle_digest", f.args("policy.json", "intent.json", "token", "bundle-other.tar"), "", scanner, keys,
			clock, want{CodeBundleInvalid, DetailBundleDigest}, exitRefused},
		{"tar_refused", plain, "", refusing, keys, clock, want{CodeBundleInvalid, DetailTarFormat}, exitRefused},
		{"size_before_tar", f.args("policy.json", "intent.json", "token", "bundle-short.tar"), "", refusing, keys,
			clock, want{CodeBundleIncomplete, DetailBundleSize}, exitRetryable},
		{"manifest_source", plain, "", otherSource, keys, clock, want{CodeBundleInvalid, DetailManifestSourceSHA},
			exitRefused},
	}
}

// cmdVerify on a request signed with the test-only key: VERIFIED with the audience, T, epoch and sequence; each
// refusal's code, detail and exit status (1 refused, 3 retryable), with standard input for any one input; and usage
// errors, which exit 2 and print nothing.
func TestVerifyCommand(t *testing.T) {
	fixture := newVerifyFixture(t)
	target := strings.Repeat("7", 64)
	var got bytes.Buffer
	var seen []Policy
	scanner := verifyTestScanner{
		read:   -1,
		bundle: Bundle{Target: target, Manifest: Manifest{SourceSHA: "45afe59ffdc2ad5213cf9b4f8ec85ae93b1abd6b"}},
		got:    &got,
		seen:   &seen,
	}
	for _, tc := range verifyCommandCases(fixture, scanner) {
		t.Run(tc.name, func(t *testing.T) {
			var stdin io.Reader = strings.NewReader("")
			if tc.stdin != "" {
				stdin = bytes.NewReader(readVerifyTestFile(t, filepath.Join(fixture.dir, tc.stdin)))
			}
			var stdout bytes.Buffer
			deps := verifyDeps{Keys: tc.keys, Scanner: tc.scanner, Clock: tc.clock}
			exit := cmdVerify(context.Background(), tc.args, stdin, &stdout, deps)
			var result VerifyResult
			if err := decodeOne(stdout.Bytes(), &result, true); err != nil || !bytes.Equal(Encode(result),
				stdout.Bytes()) {
				t.Fatalf("output %q: %v", stdout.String(), err)
			}
			if exit != tc.exit || (want{result.Code, result.Detail}) != tc.want {
				t.Fatalf("exit %d with %+v, want %d with %+v", exit, result, tc.exit, tc.want)
			}
			checkVerifyResult(t, fixture, result, target)
		})
	}
	if !bytes.Contains(got.Bytes(), fixture.bundle) || len(seen) == 0 || seen[0].Kind != KindProduction {
		t.Fatal("the scanner did not read the bundle with the policy")
	}
}

// checkVerifyResult checks what a result names besides its code: the intent's audience, epoch and sequence once it
// parsed, and T only when verified.
func checkVerifyResult(t *testing.T, fixture verifyFixture, result VerifyResult, target string) {
	t.Helper()
	parsed := result.Code != CodePolicyInvalid && result.Detail != DetailIntent
	switch {
	case parsed && (result.Audience != Audience(fixture.intent) || result.Epoch != 1 || result.Sequence != 4242):
		t.Fatalf("result %+v does not name the intent", result)
	case !parsed && (result.Audience != "" || result.Epoch != 0 || result.Sequence != 0):
		t.Fatalf("result %+v names an intent that did not parse", result)
	case (result.Code == CodeVerified) != (result.Target == target):
		t.Fatalf("result %+v and T", result)
	}
}

// readVerifyTestFile reads a file the test wrote.
func readVerifyTestFile(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// Usage errors exit 2 and print nothing: no arguments, a missing or empty flag, an unknown flag, an extra argument,
// two inputs on standard input and a file that does not exist.
func TestVerifyUsage(t *testing.T) {
	fixture := newVerifyFixture(t)
	plain := fixture.args("policy.json", "intent.json", "token", "bundle.tar")
	with := func(before []string, after ...string) []string {
		return append(append([]string{}, before...), after...)
	}
	cases := map[string][]string{
		"none":          nil,
		"missing":       plain[:6],
		"empty":         with([]string{"--policy", ""}, plain[2:]...),
		"unknown_flag":  with([]string{"--other", "x"}, plain...),
		"extra":         with(plain, "extra"),
		"positional":    with([]string{"extra"}, plain...),
		"flag_no_value": with(plain, "--bundle"),
		"two_stdin":     fixture.args("-", "-", "token", "bundle.tar"),
		"missing_file":  fixture.args("policy.json", "absent.json", "token", "bundle.tar"),
		"missing_tar":   fixture.args("policy.json", "intent.json", "token", "absent.tar"),
	}
	for name, args := range cases {
		var stdout bytes.Buffer
		deps := verifyDeps{Keys: jwksFixtureFetcher{body: fixture.jwks}, Scanner: verifyTestScanner{read: -1}}
		if exit := cmdVerify(context.Background(), args, strings.NewReader(""), &stdout, deps); exit != exitUsage ||
			stdout.Len() != 0 {
			t.Errorf("%s: exit %d, printed %q", name, exit, stdout.String())
		}
	}
}
