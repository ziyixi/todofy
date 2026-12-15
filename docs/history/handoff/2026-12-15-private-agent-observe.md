# Let a private release install the pulling release agent

Branch: claude/project-thread-p41pe9
Status: merged
Updated: 2026-12-15
Area: private-lane
Archived: 2026-12-15

## Done

- The private half: after a verified release, the private lane installs the in-cluster release agent when the cluster
  lacks it or runs an older one, and leaves the agent's observe document and public key for the ledger step. The
  agent only observes; private releases still push their cluster changes as before.
- Public half: `private-release.yml` gives the release operation alone the private checkout key for the agent and two
  runner files, logs the step's outcome as `PRIVATE_AGENT=<code>` (an `AGENT_`, `DESIRED_` or `K3S_` code, else
  `OTHER`), and the ledger step passes the two files to the private ledger command when the release left them, so
  an older pin still publishes as before. `docs/ci-cd.md` names the step.

## Remaining

None here. Going live needs the administration workflow's cluster apply and the private ledger key; both are tracked
in the private repository's handoff files.

## Merge order

Private pull request first, then this one.

## Evidence

`test_private_release_workflow` covers the notice mapping, the key's scope and the ledger step's two cases; the
private unit and type checks pass locally.
