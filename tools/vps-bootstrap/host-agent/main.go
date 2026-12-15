// Command host-agent is root's side of host-converge-v1 (contracts/host-converge-v1): it checks a converge request
// the release daemon carried in from GitHub (the intent, its OIDC token and the bundle) against the trust policy
// installed on the host and its own records, runs the bundle's converge with the shared host lock held, and answers in
// status/status.json. The same binary arms a host from the bootstrap image, checks itself for converge, recovers an
// interrupted converge at boot and verifies a request read-only for CI.
//
// One static linux-amd64 binary with no network access but GitHub's key set; it never prints file content.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
)

const usage = "usage: host-agent run | recover | verify --policy F --intent F --token F --bundle F | " +
	"arm --bundle DIR --host-root DIR --systemd SOCKET | selftest --policy F"

// Exit statuses every subcommand shares.
const (
	exitOK        = 0
	exitRefused   = 1
	exitUsage     = 2
	exitRetryable = 3
)

func main() {
	os.Exit(dispatch(context.Background(), os.Args[1:], os.Stdin, os.Stdout, os.Getenv))
}

// dispatch runs one subcommand on the real host.
func dispatch(ctx context.Context, args []string, stdin io.Reader, stdout io.Writer, getenv func(string) string) int {
	if len(args) == 0 {
		fmt.Fprintln(os.Stderr, usage)
		return exitUsage
	}
	switch args[0] {
	case "run", "recover":
		agent, err := hostAgent(stdout, getenv)
		if err != nil {
			return publishHostError(agent, err)
		}
		if args[0] == "run" && len(args) == 1 {
			return cmdRun(ctx, agent)
		}
		if len(args) == 1 {
			return cmdRecover(ctx, agent)
		}
	case "verify":
		scanner := tarScanner{CheckPolicy: CheckBundlePolicy}
		deps := verifyDeps{Keys: NewHTTPKeyFetcher(), Scanner: scanner, Clock: realClock{}}
		return cmdVerify(ctx, args[1:], stdin, stdout, deps)
	case "arm":
		return cmdArm(ctx, args[1:], stdout, getenv)
	case "selftest":
		return cmdSelftest(args[1:], stdout)
	}
	fmt.Fprintln(os.Stderr, usage)
	return exitUsage
}

// hostAgent wires the real dependencies under "/". A bad environment override still returns the agent, so the
// refusal can be published.
func hostAgent(stdout io.Writer, getenv func(string) string) (Agent, error) {
	agent := Agent{
		Paths:       PathsUnder("/"),
		IDs:         HostIDs,
		Clock:       realClock{},
		Random:      cryptoRandom{},
		Keys:        NewHTTPKeyFetcher(),
		CheckPolicy: CheckBundlePolicy,
		Runner:      execRunner{},
		Signals:     newOSSignals(),
		Dial:        DialSystemd,
		Stdout:      stdout,
	}
	config, err := ConfigFromEnv(getenv)
	agent.Config = config
	return agent, err
}

// publishHostError answers a run that cannot start (AGENT_CONFIG_INVALID) where the daemon looks.
func publishHostError(agent Agent, err error) int {
	code, detail := codeOf(err)
	agent.publishBestEffort(Status{Code: code, Detail: detail, State: StateOf(code)})
	return exitRefused
}
