package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"time"
)

// host-agent verify: the read-only check CI runs on a request (contract "Other subcommands").

const verifyUsage = "usage: host-agent verify --policy F --intent F --token F --bundle F (one F may be - for stdin)"

// VerifyResult is verify's one output line.
type VerifyResult struct {
	Audience string `json:"audience"`
	Code     string `json:"code"`
	Detail   string `json:"detail"`
	Epoch    int64  `json:"epoch"`
	Sequence int64  `json:"sequence"`
	Target   string `json:"target"`
}

// VerifyInputs are verify's four inputs, already read (one of them may have come from standard input).
type VerifyInputs struct {
	Policy []byte
	Intent []byte
	Token  string
	Bundle io.Reader
}

// verifyDeps are verify's injected dependencies.
type verifyDeps struct {
	Keys    KeyFetcher
	Scanner BundleScanner
	Clock   Clock
}

// verifyPaths are verify's four arguments as given.
type verifyPaths struct {
	Policy, Intent, Token, Bundle string
}

// cmdVerify parses --policy, --intent, --token and --bundle (each a path or "-" for stdin, at most one "-"), runs
// Verify, prints the result as one line and exits 0 verified, 1 refused, 2 usage, 3 retryable. Each file is read
// byte for byte (a token or intent file holds no trailing newline). Bad arguments or a file that cannot be opened
// or read are usage errors: nothing is printed on stdout. Verify writes nothing anywhere else.
func cmdVerify(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer, deps verifyDeps) int {
	paths, ok := parseVerifyArgs(args)
	if !ok {
		fmt.Fprintln(os.Stderr, verifyUsage)
		return exitUsage
	}
	open := func(path string) (io.ReadCloser, error) {
		if path == "-" {
			return io.NopCloser(stdin), nil
		}
		return os.Open(path)
	}
	var policy, intent, token []byte
	for _, input := range []struct {
		path   string
		limit  int64
		target *[]byte
	}{
		{paths.Policy, MaxSmallFile, &policy},
		{paths.Intent, MaxIntentBytes, &intent},
		{paths.Token, MaxTokenBytes, &token},
	} {
		raw, err := readVerifyInput(open, input.path, input.limit)
		if err != nil {
			fmt.Fprintln(os.Stderr, verifyUsage)
			return exitUsage
		}
		*input.target = raw
	}
	bundle, err := open(paths.Bundle)
	if err != nil {
		fmt.Fprintln(os.Stderr, verifyUsage)
		return exitUsage
	}
	defer bundle.Close()
	inputs := VerifyInputs{Policy: policy, Intent: intent, Token: string(token), Bundle: bundle}
	result := Verify(ctx, inputs, deps)
	if _, err := stdout.Write(Encode(result)); err != nil {
		return exitUsage
	}
	return verifyExit(result.Code)
}

// parseVerifyArgs reads the four flags: each given, nothing else, at most one "-".
func parseVerifyArgs(args []string) (verifyPaths, bool) {
	var paths verifyPaths
	flags := flag.NewFlagSet("verify", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&paths.Policy, "policy", "", "the trust policy")
	flags.StringVar(&paths.Intent, "intent", "", "the intent's exact bytes")
	flags.StringVar(&paths.Token, "token", "", "the compact token")
	flags.StringVar(&paths.Bundle, "bundle", "", "bundle.tar")
	if flags.Parse(args) != nil || flags.NArg() != 0 {
		return verifyPaths{}, false
	}
	stdinCount := 0
	for _, path := range []string{paths.Policy, paths.Intent, paths.Token, paths.Bundle} {
		if path == "" {
			return verifyPaths{}, false
		}
		if path == "-" {
			stdinCount++
		}
	}
	return paths, stdinCount <= 1
}

// readVerifyInput reads at most limit+1 bytes of path, so an oversize input reaches its own check as oversize.
func readVerifyInput(open func(string) (io.ReadCloser, error), path string, limit int64) ([]byte, error) {
	file, err := open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return io.ReadAll(io.LimitReader(file, limit+1))
}

// verifyExit is the exit status for a result's code.
func verifyExit(code string) int {
	switch {
	case code == CodeVerified:
		return exitOK
	case ClassOf(code) == ClassRetryable:
		return exitRetryable
	}
	return exitRefused
}

// Verify runs steps 4, 7, 8 and 9 without the order: the intent, the token against policy, the bundle's size and
// SHA-256 while scanning it, the manifest, sequence.json and the bundle's policy, and T. A policy that does not parse
// is POLICY_INVALID; every other answer is the code the host would give.
func Verify(ctx context.Context, in VerifyInputs, deps verifyDeps) VerifyResult {
	policy, err := ParsePolicy(in.Policy)
	if err != nil {
		return verifyAnswer(VerifyResult{}, err)
	}
	intent, err := ParseIntent(in.Intent)
	if err != nil {
		return verifyAnswer(VerifyResult{}, err)
	}
	result := VerifyResult{Audience: Audience(in.Intent), Epoch: intent.Epoch, Sequence: intent.Sequence}
	now := time.Now
	if deps.Clock != nil {
		now = deps.Clock.Now
	}
	verifier := TokenVerifier{Policy: policy, Keys: deps.Keys, Timeout: DefaultJWKSTimeout, Now: now}
	if err := verifier.Verify(ctx, in.Token, in.Intent, intent); err != nil {
		return verifyAnswer(result, err)
	}
	bundle, err := scanVerifyBundle(in.Bundle, intent, policy, deps.Scanner)
	if err == nil {
		err = CheckManifestSource(bundle.Manifest, intent)
	}
	if err != nil {
		return verifyAnswer(result, err)
	}
	result.Code, result.Target = CodeVerified, bundle.Target
	return result
}

// verifyAnswer is result with err's code and detail.
func verifyAnswer(result VerifyResult, err error) VerifyResult {
	result.Code, result.Detail = codeOf(err)
	return result
}

// scanVerifyBundle scans the bundle while hashing and counting it, reading at most bundle_bytes+1 bytes. As on the
// host, the size and digest answer before the tar's own rules: shorter is BUNDLE_INCOMPLETE (bundle_size), longer
// BUNDLE_INVALID (bundle_size), another SHA-256 BUNDLE_INVALID (bundle_digest).
func scanVerifyBundle(r io.Reader, intent Intent, policy Policy, scanner BundleScanner) (Bundle, error) {
	if r == nil || scanner == nil {
		return Bundle{}, refuse(CodeBundleIncomplete, DetailBundleSize)
	}
	limited := &io.LimitedReader{R: r, N: intent.BundleBytes + 1}
	hash := sha256.New()
	stream := io.TeeReader(limited, hash)
	bundle, scanErr := scanner.Scan(stream, intent, policy)
	_, drainErr := io.Copy(io.Discard, stream)
	size := intent.BundleBytes + 1 - limited.N
	switch {
	case drainErr != nil || size < intent.BundleBytes:
		return Bundle{}, refuse(CodeBundleIncomplete, DetailBundleSize)
	case size > intent.BundleBytes:
		return Bundle{}, refuse(CodeBundleInvalid, DetailBundleSize)
	case hex.EncodeToString(hash.Sum(nil)) != intent.BundleSHA256:
		return Bundle{}, refuse(CodeBundleInvalid, DetailBundleDigest)
	case scanErr != nil:
		return Bundle{}, scanErr
	}
	return bundle, nil
}
