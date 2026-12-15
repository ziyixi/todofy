# PLAN: host-converge-v1 agent work packages (temporary)

This file is deleted when the work packages are integrated. It splits the rest of the host agent
(`tools/vps-bootstrap/host-agent`) into four work packages that own disjoint files. The contract
(`contracts/host-converge-v1/README.md` and its fixtures) is the specification; where this plan and the contract
differ, the contract wins.

## Ground rules for every package

- Start from this branch's skeleton commit. Fill in only the files your package owns. Do not change the **frozen**
  files below. If one of them, or the contract or a fixture, needs a change, say so in your handback, with the reason
  and the exact edit. The integrator makes it.
- Frozen files:
  - `tools/vps-bootstrap/host-agent/BUILD.bazel`, which already lists every file named here
  - `main.go`, `protocol.go`, `codes.go`, `types.go`, `deps.go`
  - `fixture_test.go`, `codes_test.go`, `tokengen_test.go`
  - everything under `contracts/host-converge-v1/`
  - `go.mod`, `go.sum`, `MODULE.bazel`
  - the docs and handoff files
- Keep every exported and unexported signature in your files as the skeleton declares it. You may add unexported
  helpers, types and constants in your own files.
- Replace each placeholder test (`t.Skip("TODO(WPn)")`) in your test files with the test its comment names. Tests are
  table-driven and read the shared fixtures through `fixtureJSON` and `fixtureBytes`. Compare answers with
  `errorCode(err)`. Do not copy fixture data into Go.
- **Integration tests** call functions another package owns. Call `needsWork(t, err)` with the error of one probing
  call, so they skip while that function is still the skeleton's (`errNotImplemented`). Every package's own **unit**
  tests must pass without any other package.
- Checks: run these from `tools/vps-bootstrap/host-agent`:
  - `gofmt -l .` (empty)
  - `go vet .`
  - `go test ./...`
  - `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o /dev/null .`
  - `GOOS=linux go vet .`

  Run this from the repository root: `go run ./tools/bazel/go/goclean -mode=all -root . tools/vps-bootstrap/host-agent/*.go`.
  Rule SIZE allows cyclomatic complexity 20, 5 positional parameters, 120 lines per non-test function and 1000 lines
  per file. Keep lines at 120 characters or fewer. Do not run Bazel.
- Errors are `refuse(code, detail)` with a code from `codes.go` and a fixed detail. Never put file content, a token or
  a path in an error, a status or a log line.
- Commit locally on your own branch from the skeleton. Never push. End commit messages with the repository's
  `Co-Authored-By` line.

## Merge order

WP1 and WP2 are independent of each other. WP3 and WP4 build on both, and are independent of each other. All four may
start at once. The integrator merges WP1, WP2, WP3, WP4 in that order, then:

1. deletes `errNotImplemented` and `needsWork`, so any body still left as a TODO fails to compile;
2. runs every check above, with no test skipped except the device case that needs root;
3. deletes this file;
4. updates `handoff/host-agent-contract.md`.

## WP1: token, intent and policy verification, and `verify`

Owns:

- `tools/vps-bootstrap/host-agent/intent.go`: `ParseIntent`, `CanonicalIntent`, `Audience`
- `tools/vps-bootstrap/host-agent/jwt.go`: `ParseJWT`, `decodeSegment`, `decodeObject`, `claimsFrom`, `checkHeader`,
  `VerifySignature`, `TokenVerifier.Verify`
- `tools/vps-bootstrap/host-agent/jwks.go`: `ParseJWKS`, `NewHTTPKeyFetcher`, `httpKeyFetcher.Fetch`. The client uses
  no proxy and follows no redirect. It reads at most 64 KiB + 1 and sets a short timeout.
- `tools/vps-bootstrap/host-agent/policy.go`: `ParsePolicy`, `Policy.Validate`, `CheckClaims`, `CheckBundlePolicy`,
  `ReadInstalledPolicy`
- `tools/vps-bootstrap/host-agent/verify.go`: `cmdVerify`, `Verify`
- Tests:
  - `intent_test.go`
  - `jwt_test.go`
  - `jwks_test.go`
  - `policy_test.go`
  - `verify_test.go`
  - `fuzz_test.go`

Tests to make pass (all unit tests):

- `TestIntentCases`: every row of `contracts/host-converge-v1/fixtures/intent-cases.json`, including the audiences.
- `TestTokenCases`: every row of `contracts/host-converge-v1/fixtures/token-cases.json`. Use a fake `KeyFetcher` that
  serves `test-only-jwks.json` and the clock at `now`. Run the case's policy file, then `CheckManifestSource` for
  `manifest_source_sha`.
- `TestParseJWTStrict`: syntax refusals beyond the fixtures, such as whitespace, non-object JSON and an `aud` list.
- `TestKeySetCases`: every row of `jwks-cases.json`, built from `test-only-jwks.json` as its description says.
- `TestHTTPKeyFetcher`: an `httptest` TLS server answering 200, non-200, a redirect, a 64 KiB + 1 body and a hang.
  Every failure must be `INTENT_KEYS_UNAVAILABLE`.
- `TestPolicyCases`: every row of `policy-cases.json` and both policy fixtures.
- `TestCheckBundlePolicy`: `policy_invalid`, `policy_kind` and `policy_epoch`.
- `TestPolicyKindsDisjoint`: the production policy refuses every drill case's claims, and the drill policy refuses
  every production case's claims.
- `TestVerifyCommand`: `cmdVerify` with a fake `KeyFetcher` and a fake `BundleScanner`. Check the JSON line, each exit
  status (0, 1, 2, 3), `-` for standard input (at most one) and the usage errors.
- `FuzzParseIntent`: seeded from `intent-cases.json`. Whatever it accepts re-encodes to the same bytes.
- `FuzzParseJWT`: seeded from `token-cases.json`. It never panics.
- `FuzzParsePolicy`: seeded from `policy-cases.json`.
- `FuzzParseJWKS`: seeded from `test-only-jwks.json`. A returned key is always 2048 to 4096 bits with exponent 65537.

## WP2: request files, staging and the tar, replay, floor, budgets and status

Owns:

- `tools/vps-bootstrap/host-agent/files.go`: `openDaemonFile`, `openRequestDir`, `ReadRequest`, `ReadEcho`,
  `OpenBundle`, `LockHost`, `readRootFile`, `WriteAtomic`, `FileSHA256`. The patterns are in
  `tools/vps-bootstrap/connector-upgrade/files.go`.
- `tools/vps-bootstrap/host-agent/bundle.go`: `readTar`, `checkEntryName`, `checkContents`, `ComputeTarget`,
  `discardSink`, `tarScanner.Scan`, `StageBundle`, `RehashStage`, `PruneStages`
- `tools/vps-bootstrap/host-agent/state.go`: `LoadState`, `SaveState`, `LoadArmMarker`, `LoadInstalled`,
  `EffectiveFloor` and the `AgentState` methods
- `tools/vps-bootstrap/host-agent/status.go`: `Publisher.Publish`, `StatusFor`, `Progress`
- Tests:
  - `files_test.go`
  - `bundle_test.go`
  - `bundle_fuzz_test.go`
  - `state_test.go`
  - `status_test.go`

Tests to make pass (all unit tests; the bundle's policy check is injected as a `BundlePolicyCheck`):

- `TestRequestFileCases`: every row of `request-file-cases.json`. Use the test's own uid as the daemon's
  (`IDs{Root: uid, Daemon: uid}`) and another owner through a fake `IDs`. The device case runs only as root.
- `TestLockHost`: a free lock, a held lock (`HOST_BUSY`), and a lock that is missing, a symlink, or not root's
  (`HOST_LOCK_INVALID`).
- `TestWriteAtomic`: mode, owner, replacement, and no temporary file left behind.
- `TestTarCases`: every row of `tar-cases.json`, with each tar built from its description in the test.
  - Run each through `tarScanner.Scan` and through `StageBundle`.
  - Use a fake policy check, plus `CheckBundlePolicy` behind `needsWork`.
  - Accepted tars must give the case's T.
- `TestTargetCases`: every row of `target-cases.json`.
- `TestStageBundleCleansUp`: a refused bundle leaves no stage. An accepted one keeps only `bundle/` and `intent.json`.
- `TestRehashStage`: a changed, missing or extra file is `STAGE_MISSING`.
- `TestFloorCases`: every case and every update in `floor-cases.json`.
- `TestReplayCases`: every row of `replay-cases.json`.
- `TestBudgetCases`: every row of `budget-cases.json`.
- `TestRetryStreak`: covers `NextStreak`.
- `TestStateRoundTrip`: a missing file gives `NewAgentState`. Canonical bytes round-trip. An unknown key, another
  protocol or oversize is `HOST_STATE_INVALID`.
- `TestPublishStatus`: given the same clock and answer, `Publish` writes each `status-*.json` byte for byte, with mode
  0644 and the daemon's group.
- `TestStatusShape`: every status that `StatusFor` and `Progress` give matches the patterns in `status.schema.json`.
- `FuzzReadTar`: seeded with the tars from `tar-cases.json`. It never panics, and nothing accepted has a name that
  `checkEntryName` refuses.

## WP3: the run, converge, signals, echo, connector fallback and lockouts

Owns:

- `tools/vps-bootstrap/host-agent/run.go`: `cmdRun`, `Agent.Run`, `Agent.handle`, `Agent.settle`
- `tools/vps-bootstrap/host-agent/recover.go`: `cmdRecover`, `Agent.finishInterrupted`, `convergeStatePresent`
- `tools/vps-bootstrap/host-agent/converge.go`: `ParseLine`, `NeedsRollback`, `MapRun`, `MapRecover`,
  `Agent.converge`, `execRunner.Start`. The child gets fds 3 and 4 through `ExtraFiles`, runs in its own process
  group, and gets only `FixedPath`.
- `tools/vps-bootstrap/host-agent/echo.go`: `Agent.AwaitEcho`, `Agent.confirmer`
- `tools/vps-bootstrap/host-agent/fallback.go`: `Agent.ConnectorFallback`, `committedBuilds`
- Tests:
  - `run_test.go`
  - `recover_test.go`
  - `converge_test.go`
  - `echo_test.go`
  - `fallback_test.go`

Unit tests:

- `TestConvergeResults`: every row of `converge-results.json` in mode `run`, through `ParseLine`, `NeedsRollback` and
  `MapRun`.
- `TestExecRunner`: a fake converge, a shell script written by the test. The test sets `ChildSpec.Path` to `/bin/sh`.
  Check fd 3 is the lock, fd 4 the pipe, the environment exactly `FixedPath`, the working directory and the exit
  status.
- `TestSignalForwarding`: through a fake `Signals` and a fake `ConvergeRunner`:
  - the first SIGTERM reaches the child once, and later ones do not;
  - the result line printed after the signal is still read;
  - a `confirming` phase line calls `confirm` once.

Integration tests (need WP1 and WP2):

- `TestRecoverModeCases`: every row of `converge-results.json` in mode `recover`, through `finishInterrupted` with a
  fake runner.
- `TestStageMissing`: STATE with no pending run, or a pending run whose stage changed, is `STAGE_MISSING`. A pending
  run whose rollback was already tried is `CONVERGE_ROLLBACK_INCOMPLETE`.
- `TestAwaitEcho`: only the echo for this request and nonce ends the wait. Unsafe, malformed and stale echoes do not.
  The timeout gives `TRANSPORT_UNCONFIRMED`. The published `echoing` status carries the nonce.
- `TestConfirmer`: `confirmed\n` is written once to fd 4 after the echo, and nothing is written without it.
- `TestConnectorFallback`: the other slot starts only when the active slot's unit is not active and the other binary's
  digest is in the bridge's committed history. Use a fake `Systemd` and a temporary host root.
- `TestRunConverged`: a full run under a temporary root with fakes for the clock, nonces, keys (test JWKS), runner and
  systemd, using the fixtures' request and a tar built as in WP2's tests.
  - Check the published statuses in order: `received`, `echoing`, `converging`, then `CONVERGED`.
  - Check the floor, `seen`, the replay record, the kept stages and the journal line.
- `TestRunRefusals`: each answer before converge, from a missing request through `TARGET_EXHAUSTED`, including an
  unreadable or invalid installed policy (`HOST_STATE_INVALID`). The host and STATE stay unchanged, and replay stores
  exactly the stored classes.
- `TestRunReplayAndLockout`: a stored answer is published again byte for byte and nothing runs. A lockout answers
  `HOST_REVIEW_REQUIRED` naming it.
- `TestRunBusy`: a held lock answers `HOST_BUSY` and leaves `state/agent.json` alone.

## WP4: arm, selftest, D-Bus and the units

Owns:

- `tools/vps-bootstrap/host-agent/arm.go`: `cmdArm`, `Armer.Arm`, `Armer.firstArmChecks`, `ArmFloor`, `Armer.writeArm`
- `tools/vps-bootstrap/host-agent/armhost.go`: `ArmCategoryPaths`, `ReadArmImage`, `ReadHostFacts`
- `tools/vps-bootstrap/host-agent/selftest.go`: `cmdSelftest`, `Selftest`
- `tools/vps-bootstrap/host-agent/systemd.go`: `DialSystemd` and the `dbusSystemd` methods. Use EXTERNAL auth with the
  numeric uid, no Hello, and wait for each job's result.
- `tools/vps-bootstrap/host-agent/units/` (all three templates)
- Tests:
  - `arm_test.go`
  - `armhost_test.go`
  - `selftest_test.go`
  - `systemd_test.go`
  - `units_test.go`

Unit tests:

- `TestArmFloor`: `ArmFloor` takes the largest of its inputs and never lowers the floor.
- `TestDialSystemdUnavailable`: a missing socket is `ARM_SYSTEMD_UNAVAILABLE`.
- `TestDbusSystemd`: `Reload`, `Enable`, `Start` (a job ending `done`, `failed` or `canceled`) and `ActiveState`,
  through a fake `systemdConn`.
- `TestUnitKeyLines`: pins these lines (the same keys are in `contracts/host-converge-v1/README.md` "Units"):
  - the `.path` unit: `PathChanged=`, `TriggerLimitIntervalSec=0`
  - the service: `StartLimitIntervalSec=0`, `TimeoutStartSec=1800`, `KillMode=mixed`, `TimeoutStopSec=900`,
    `Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin`, `ExecStart=` the agent with `run`, `ProtectSystem=strict`
  - the recovery unit: `ConditionPathExists=/var/lib/personal-cloud/converge`, `After=` naming `k3s.service`,
    `ExecStart=` with `recover`
  - only the path and recovery units have `[Install]`

Integration tests (need WP1 and WP2):

- `TestArmCases`: every row of `arm-cases.json` against a temporary host root and a fake `Systemd`. A row with `runs`
  arms that many times. Check the code, mode, steps in order, floor, refused list (sorted by category, the K3s
  configuration's digest empty) and cleared lockouts. Compare `status/arm.json` and `status/arm-refusal.json` with the
  fixtures' shape.
- `TestReadHostFacts`: facts read from a synthetic host root (os-release, node name, markers, digests per category).
- `TestReadArmImage`: an image whose bundle fails a rule is `ARM_BUNDLE_INVALID`. A good one gives its baseline,
  policy, agent digest and configuration.
- `TestSelftest`: `SELFTEST_OK`, `SELFTEST_POLICY_INVALID` and `SELFTEST_LAYOUT_INVALID` (a wrong owner or mode on a
  host-converge directory), plus the exit status.
