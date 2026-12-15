package main

import (
	"context"
	"io"
)

// host-agent verify: the read-only check CI runs on a request (contract "Other subcommands").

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

// cmdVerify parses --policy, --intent, --token and --bundle (each a path or "-" for stdin, at most one "-"), runs
// Verify, prints the result as one line and exits 0 verified, 1 refused, 2 usage, 3 retryable.
func cmdVerify(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer, deps verifyDeps) int {
	// TODO(WP1): flag.NewFlagSet with ContinueOnError; read inputs with their caps; Verify; Encode to stdout;
	// exit status from ClassOf(result.Code).
	return exitUsage
}

// Verify runs steps 4, 7, 8 and 9 without the order: the intent, the token against policy, the bundle's size and
// SHA-256 while scanning it, the manifest, sequence.json and the bundle's policy, and T.
func Verify(ctx context.Context, in VerifyInputs, deps verifyDeps) VerifyResult {
	// TODO(WP1)
	return VerifyResult{Code: CodeHostStateInvalid, Detail: "not_implemented"}
}
