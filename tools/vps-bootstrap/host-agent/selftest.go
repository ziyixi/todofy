package main

import "io"

// host-agent selftest: the gate converge runs on a new agent before installing it (contract "Other subcommands").

// SelftestResult is selftest's one output line.
type SelftestResult struct {
	Code     string `json:"code"`
	Protocol string `json:"protocol"`
	Revision int    `json:"revision"`
}

// cmdSelftest parses --policy (and the hidden --root for tests), runs Selftest under "/" with the host IDs, prints the
// result and exits 0 only for SELFTEST_OK.
func cmdSelftest(args []string, stdout io.Writer) int {
	// TODO(WP4)
	return exitUsage
}

// Selftest checks the binary's protocol, that policyRaw is a valid policy (SELFTEST_POLICY_INVALID) and that the
// host-converge directories have their owners and modes (SELFTEST_LAYOUT_INVALID; absent before the first arm is
// fine).
func Selftest(policyRaw []byte, paths Paths, ids IDs) SelftestResult {
	// TODO(WP4)
	return SelftestResult{Code: CodeSelftestLayout, Protocol: Protocol, Revision: AgentRevision}
}
