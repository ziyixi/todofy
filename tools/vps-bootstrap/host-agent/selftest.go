package main

import (
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"syscall"
)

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
	flags := flag.NewFlagSet("selftest", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	policy := flags.String("policy", "", "the trust policy the new agent is installed with")
	root := flags.String("root", "/", "the host's root (tests)")
	if flags.Parse(args) != nil || flags.NArg() != 0 || *policy == "" || *root == "" {
		fmt.Fprintln(os.Stderr, usage)
		return exitUsage
	}
	result := SelftestResult{Code: CodeSelftestPolicy, Protocol: Protocol, Revision: AgentRevision}
	if raw, err := readSelftestPolicy(*policy); err == nil {
		result = Selftest(raw, PathsUnder(*root), HostIDs)
	}
	_, _ = stdout.Write(Encode(result))
	if result.Code != CodeSelftestOK {
		return exitRefused
	}
	return exitOK
}

// readSelftestPolicy reads the policy file, at most MaxSmallFile bytes.
func readSelftestPolicy(path string) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, MaxSmallFile+1))
	if err == nil && len(raw) > MaxSmallFile {
		err = errors.New("policy too large")
	}
	return raw, err
}

// Selftest checks the binary's protocol, that policyRaw is a valid policy (SELFTEST_POLICY_INVALID) and that the
// host-converge directories have their owners and modes (SELFTEST_LAYOUT_INVALID; absent before the first arm is
// fine).
func Selftest(policyRaw []byte, paths Paths, ids IDs) SelftestResult {
	result := SelftestResult{Code: CodeSelftestOK, Protocol: Protocol, Revision: AgentRevision}
	if _, err := ParsePolicy(policyRaw); err != nil {
		result.Code = CodeSelftestPolicy
	} else if !layoutValid(paths, ids) {
		result.Code = CodeSelftestLayout
	}
	return result
}

// layoutValid is every host-converge directory either absent (only before the first arm: an armed host has them
// all) or a directory, not a link, with exactly its owner, group and mode; on an armed host the marker names this
// binary's protocol.
func layoutValid(paths Paths, ids IDs) bool {
	armed := armExists(paths.Marker)
	for _, spec := range paths.Layout(ids) {
		info, err := os.Lstat(spec.Path)
		if errors.Is(err, os.ErrNotExist) && !armed {
			continue
		}
		if err != nil || !info.IsDir() || uint32(info.Mode()&^os.ModeDir) != spec.Mode {
			return false
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || int(stat.Uid) != spec.UID || int(stat.Gid) != spec.GID {
			return false
		}
	}
	return !armed || readMarkerState(paths, ids) == MarkerPresent
}
