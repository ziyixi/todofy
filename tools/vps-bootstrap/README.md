# VPS bootstrap bundle

This tool prepares the public, immutable input to the existing one-time installer. Normal releases use the daemon API through Actions. Configuration and recovery limits are documented in [rebuild](../../docs/rebuild.md).

<a id="prepare-locally"></a>

## Build the public bundle

From the repository root, use the exact tested source SHA and published image digests:

```sh
bazel build //platform:bootstrap_bundle \
  --embed_label=<verified-full-source-sha> \
  --define=TODOFY_NEWSLETTER_IMAGE=ghcr.io/<owner>/<repository>-newsletter@sha256:<digest> \
  --define=TODOFY_PLATFORM_IMAGE=ghcr.io/<owner>/<repository>-platform@sha256:<digest> \
  --define=TODOFY_CODEX_GATEWAY_IMAGE=ghcr.io/<owner>/<repository>-codex-gateway@sha256:<digest>
```

The gateway value may be empty for an existing paired release. Both paired images remain required. The original validators reject foreign repositories, mutable tags, partial digests and invalid source identities. The rule uses the declared public profile, reviewed YAML, AppArmor policy, installer sources and fixed kubectl; it does not read host credentials, apply resources or contact the VPS.

The resulting directory contains rendered foundation/runtime resources, allowed setting names, pinned versions, standard units and stdlib installer modules. `manifest.json` binds their bytes to the source SHA and image references. These checksums establish internal consistency. Actions uploads the same directory through `package-vps`.

## Installer contract

The supported host is Ubuntu 24.04 Linux amd64 with its existing Python stdlib, systemd, network prerequisites and enabled AppArmor parser/includes. No application Python runtime is installed on the host. K3s, cloudflared and image versions/checksums come from the reviewed bundle and [versions.json](../../platform/versions.json). Tunnel transport also needs its documented outbound connectivity.

Host installation and recovery require the owner's separate authorization and controlled runbook. The public bundle contains no credentials or private state. Private inputs remain outside Git, images and logs; their shape and independent-token checks are enforced by `config.py` and generated `allowedkeys.json`. They cannot override controlled paths, release identities, service URLs or loader variables.

The installer preserves the stopped source state, creates only its declared services/resources, and refuses foreign managed files or nonempty conflicting destinations. The existing SSH connector stays outside its scope. The runtime daemon uses namespace-scoped Kubernetes identities. The separately authorized native Actions identity manages cluster-scoped resources; its handoff belongs to the private runbook.

On a new disk, before any workload starts, the installer runs the daily backup CronJob's pod once as the Job
`platform-restore` (`personal-cloud restore`): when Newsletter's database is absent, the newest complete
[off-site backup](../../storage/docs/vps-backup.md) is downloaded, checked and rebuilt in place (`state_restore`
`restored`); with no backup recorded it starts empty (`nothing_recorded`); with a database present, migrated or kept, it
reads nothing (`current`). A failure stops the install before Newsletter starts (`STATE_RESTORE_FAILED`). The release
ledger is not restored: it belongs to the host it ran on, and the install starts its own.

Initial Newsletter admission remains held and its daily trigger suspended. `complete_held` records completion of bootstrap only. The first verified Actions release must use the bootstrap source identity, check drain/freeze, actual digest/generation/process provenance, then resume admission and the trigger. Unknown business outcomes and frozen inputs stay intact.

## Fixed node address and DNS

`node_address.py` owns the reviewed fixed address, dummy interface, K3s dependency and explicit resolver set. Neither the API address nor cluster DNS depends on DHCP. It checks existing network/configuration ownership before changes, and waits for the Node address, API EndpointSlice, in-Pod API access and DNS observations. The exact constants and accepted prior templates live in that module; the public documentation does not duplicate them.

A matching retry verifies existing state. The explicit rollback restores the prior reviewed configuration; it does not discard application state. A failed or partial migration stops for review. See [host address recovery](../../docs/rebuild.md#主机地址变化).

## Recovery boundaries

A completion marker binds one exact public bundle. Repeating that completed bundle reports `already_initialized`; a different bundle uses the normal release path. An incomplete retry keeps the same input and checkpoint. Neither path forces unknown deliveries complete, deletes old state, reopens admission or starts a retired Compose stack.

<a id="connector-on-recovery"></a>

The platform connector has two host layouts. A fresh install writes the A/B slot units only
(`cloudflared-platform@.service`, the upgrade `.path` and its oneshot service) and the `active-slot` marker beside
the connector binary, and starts slot `a` with the upgrade watch; the bundle's single `cloudflared-platform.service`
is for hosts installed before the slots. Owner recovery (`recover.py`) reads that marker, the same one the upgrade
helper switches and the observer reads. On a host without it, recovery rewrites, enables and restarts the single unit
as before. On an A/B host it never writes, enables or starts the single unit: it enables and restarts the active slot,
enables and starts the upgrade watch, and then stops and disables a single unit an earlier install or recovery left
behind, so no second connector runs the compatibility copy the observer does not hash. An unreadable marker stops
recovery before any host change. Recovery does not move a host from one layout to the other; the
[converge](#converge) does.

Recovery also loads the bundle's [observer AppArmor profile](../../platform/apparmor/README.md): it replaces a release
that profile supersedes and refuses any other file, so an installed host receives a changed profile only through an
owner-run recovery or converge (or `observer_policy.py`) with a bundle that carries it. Recovery and the converge take
only the bundle of the currently accepted platform release, and only a Newsletter and platform release on `main` builds
one (the `vps-bootstrap-<sha>` artifact of the `VPS bootstrap bundle` job, kept 30 days); a change to the installer or
the profile alone selects no release, so it reaches a host with the next such release, or with the one the owner
dispatches for it ([owner path](../../docs/rebuild.md#宿主组件收敛)). Recovery never installs a pin: it takes a bundle
whose `versions.json` differs from the install's only when each binary on the host is one the host may run: that
bundle's, the build the last converge recorded (a converge, or a rollback that kept K3s on its pin), or the install's,
which for K3s only while no converge recorded a K3s build (Kubernetes supports no downgrade), unless the install's K3s
is also the bundle's pin. The connector may also be any build root's committed history names (the
[upgrade bridge](#connector-upgrade-bridge)'s `state/committed.json`, root's 0600 file): a release's upgrade commits
builds no converge recorded, and one whose upgrade rolled back or was refused still goes ready with the host on the
build before. It reads the converge record and that history only when K3s is not the bundle's pin or the connector
neither the bundle's nor the install's. A record that is not root's file with mode 0600, or does not read, stops
recovery before any host change (`CONVERGE_MARKER_INVALID`); the converge stops on it the same way, and a rollback that
would record a kept K3s in it leaves its path in `remaining` for review. A history that is not root's 0600 file, or not
in the contract's form, names no build.

<a id="converge"></a>

## Converge an installed host

`install.py` refuses a second bundle on an installed host and recovery keeps the host's layout, connector units and
binaries, so a host installed before the A/B slots, one whose slot units are older than its bundle's, or one whose K3s
or connector is older than [versions.json](../../platform/versions.json), changes only through the owner-run converge
(`converge.py`), in the owner VPS bootstrap session, with the bundle of the currently accepted platform release:

```sh
/usr/bin/python3 -E -s <bundle>/installer/converge.py --installed-bundle <install bundle> --bundle <bundle>
```

Before it changes anything it checks the install's completion marker, the unchanged profile, its own place in the
bundle and the release ledger (before any release, only the install's own bundle), and that each binary and unit file
it would replace is the install's, the last converge's or the bundle's own; anything else stops for review. When K3s
changes it also reads the Node's kubelet version: a pin older than it, or more than one minor ahead of it, stops for
review (`CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`), because Kubernetes supports neither a downgrade nor a skipped
minor; such a pin needs a release in between, one minor at a time. The new K3s restarts on the host's own
`k3s.service` and `config.yaml`, which the converge does not change, so it also requires both to be the bundle's
rendering (or that rendering before the fixed node address, which the node-address migration rewrites); anything else
stops for review (`CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED`) with the host unchanged. A host already on the bundle's
layout and pins, whose Node runs the pinned kubelet, answers `already_converged` and changes nothing; with a pinned K3s
binary whose Node the API cannot name within its deadline, it stops (`CONVERGE_CLUSTER_UNAVAILABLE`) rather than take
the host for one to restart. While the upgrade helper runs (a release's connector upgrade) it stops with the host
unchanged (`CONVERGE_UPGRADE_HELPER_RUNNING`): run it again once the helper's run ended, at most its unit's
`TimeoutStartSec` later. Otherwise it:

1. stops the upgrade `.path` and lifts a start limit that stopped it or its service, so from here no helper run changes
   the connector until the run starts the watch again (step 3); a helper the watch started since the check stops the
   run (`CONVERGE_UPGRADE_HELPER_RUNNING`) before it surveys, downloads or keeps anything, so nothing is put back under
   that helper and only the watch starts again (a watch that does not start answers `failed` with it in `remaining`).
   Then it surveys the host again for what it changes, downloads the pinned builds the host lacks into its private
   working directory, each checked against its SHA-256 (a mismatch stops it with the host unchanged but for the watch,
   started again), and keeps there a copy of every file it may change and the connector units' states (the watch's as
   it was before it stopped);
2. loads the bundle's observer AppArmor profile when the host has an older release;
3. drops a run the helper left pending (one its unit's timeout or a reboot cut off: the helper's next run would
   otherwise put back the slot that run started from, over what the converge put in place) with the binaries it kept
   in a slot (`cloudflared.previous`, `.cloudflared.download`), its attempts and recent answers kept; lays down the A/B
   layout and the slot units with a fresh install's own steps (`cluster.py`) and moves the connector new connection
   first: the target slot (`a` on a host installed before the slots; the other slot on an A/B host whose connector is
   older or whose slot unit changed) restarts on the pinned build and passes the upgrade helper's health check
   (`/ready` and at least two tunnel connections) before the `active-slot` marker names it and the old unit stops; the
   slot must stay healthy alone (a kept slot too: a candidate left running in the other slot stops), a changed upgrade
   `.path` restarts on its new file, an unchanged one starts again, and the single unit's file then goes. The upgrade
   helper is the bundle's static binary (`installer/connector-upgrade`): it replaces an earlier Python helper
   (`upgrade-connector.py`), whose units change only the upgrade `.path` and its service, so the running slot stays;
   the bridge's directories get their owners, and once the watch runs again root's committed history names the pinned
   build and the protocol marker is written ([upgrade bridge](#connector-upgrade-bridge));
4. checks that the connector has converged (the active slot and the upgrade `.path` `active`, the other slot neither
   enabled nor running, and no pending helper run or leftover: a slot restarting after it exited has not, though one
   that is gets the slot health check's time to come back), then replaces K3s last: the
   build's SHA-256 is checked again before use, a K3s whose systemd state cannot be read stops the run before K3s
   changes (`CONVERGE_K3S_INVOCATION_UNKNOWN`, rolled back), the run notes K3s's systemd invocation once the pinned
   binary is in place, K3s restarts on its one node (containers keep running) and the run waits for the API and the
   Node Ready on the pinned kubelet version. The host's kubectl is K3s's own `k3s kubectl`, so it moves with K3s; the
   `kubectl` entry in versions.json is installed nowhere, so a bump to it changes nothing on the host;
5. checks that the host is converged, notes that in its kept copies, records the pins, slot units and bundle it now
   runs beside the completion marker (`personal-cloud-converge.json`, root's; a later converge replaces those too) and
   drops the kept copies. A record written by another bundle still reads: a slot unit it lacks has nothing recorded,
   and a name this bundle no longer has is ignored.

A failure or an interrupt, a closed session included, puts every kept file and unit state back, connector first (the
original unit starts before the new slot stops), and answers `rolled_back` with the failure's code. K3s is the one
exception once its new build is in place: that build may have started, and Kubernetes supports no downgrade, so the
rollback never puts the original K3s back. Which build K3s stays on comes from its binary: the pinned build (it may have
started) or the build it was before (its write never happened, so K3s never changed); any other build leaves the
binary's path in `remaining` for owner review, never recorded or restarted. On the pinned build the rollback records it
in the converge record (so recovery accepts it and a later converge replaces it), restarts `k3s.service` only when K3s
has not started since its binary was replaced (its systemd invocation is still the one the run noted once the pinned
binary was in place, or the run was cut off before it noted one: the earlier build may still run, as when the run
stopped between the binary and the restart) or does not run at all, and waits for the API and the Node Ready on the
pinned build. A K3s that did start since, perhaps still starting, only gets time: neither a slow API answer nor a slow
start restarts it. The answer carries `"k3s": "kept_pinned"`, and a rerun converges the rest, with the same bundle or a
later one. If that Node does not get Ready, or systemd cannot say how K3s runs (never a restart on a guess), the answer
is `failed` with `k3s.service` in `remaining`: K3s needs the owner's review in the owner VPS bootstrap session, and
`converge.py --rollback` then waits for it again (restarting it only as above) and finishes. Any other rollback that
cannot finish also answers `failed` with what is left and keeps the copies; the next converge refuses until
`converge.py --rollback` puts them back. A run cut off after it converged (before its record was written) is not rolled
back: `--rollback` only writes the record and drops the copies, and answers `converged`; `"finish": "incomplete"` on a
`converged` answer means the same step failed and `--rollback` finishes it. Dropping the copies takes the snapshot first
after a rollback and last after a converged run, so a drop cut off part-way still leaves `--rollback` the right end.

<a id="connector-upgrade-bridge"></a>

## Connector upgrade bridge

On a host the install or converge moved to it, a cloudflared bump reaches the host with the next paired VPS release,
without an owner session ([contracts/connector-upgrade-v1](../../contracts/connector-upgrade-v1/README.md)). The
release daemon, at its release's `connector` checkpoint (after the release activated, before it is ready), writes a
request for its image's pinned build into `/var/lib/personal-cloud/connector-upgrade/request/`, a directory its user
owns; the `.path` watch starts root's helper (`connector-upgrade`, a static Go binary built by
`//tools/vps-bootstrap/connector-upgrade` and copied into the bundle by `prepare.py`). The helper:

- refuses a version below the last one root committed (`DOWNGRADE`), the last version with another digest
  (`SHA_CONFLICT`), and a build that already failed the health gate three times (`ATTEMPTS_EXHAUSTED`); it reads the
  request through `openat` and `fstat` (a regular file, one link, the daemon's user's, at most 1 KiB);
- downloads the build into the inactive slot, keeping that slot's binary as `cloudflared.previous`, checks its
  SHA-256, starts the slot and runs the health gate converge uses; then stops the old slot and waits for the daemon to
  echo its root nonce, which the daemon does only after the deploy client's next authenticated poll reached it (through
  the new connector);
- commits on the echo (units, `active-slot`, the compatibility copy and the history), and otherwise puts the previous
  slot back, new connection first, and gives the target slot its earlier binary back. Only health-gate rollbacks count
  against a build's attempts; a run cut off part-way is finished by the next run (`INTERRUPTED`).

The helper's unit is bounded (`TimeoutStartSec=480`, a start limit, and a sandbox that writes only the connector
directory and the bridge's `status/` and `state/`); the daemon never holds a release on it and moves on after at most
540 s. The daemon writes a release's request once and writes it again at most twice, 30 s apart and only while no status
stands or the idle helper's answer names another request (a path event its watch missed), never after the helper refused
a file it could not read; its confirmation echo is written while the helper waits for it and starts the helper again
only when that wait just ended, a run that only republishes its answer. So one request starts the helper at most three
times, and two releases in a row stay within the unit's start limit (six starts in ten minutes). A helper started more
often than that is refused (`start-limit-hit`) and stops its `.path` watch (`failed`): later releases go ready with their
connector unchanged, each after about 90 s at the checkpoint (the daemon moves on 30 s after its last nudge went
unanswered). Nothing reports the failed watch itself (the observer reads the slot units, not the watch): Fleet's
`host_component_outdated` names the host only once a release pins another build than the active slot runs; while the
pin stays the same only the host shows it (the helper's status still names an earlier release's request, and
`systemctl is-failed cloudflared-platform-upgrade.path` answers `failed`). The owner brings the watch back with a
converge (it lifts the limit and starts the watch) or on the host with `systemctl reset-failed
cloudflared-platform-upgrade.service cloudflared-platform-upgrade.path` and `systemctl start
cloudflared-platform-upgrade.path`; the next release asks again.
The daemon leaves a host without the protocol marker alone, so until the owner's converge, a host installed before the
bridge changes its connector only through the converge. K3s always changes only through the converge.

<a id="initial-client-repair"></a>

The bounded `repair.py` compatibility path is for the original bootstrap client and an empty API release ledger. It accepts only a reviewed replacement with unchanged host/foundation configuration, preserves queued and unknown business records, and finishes held. It is not a general second installer or an API resume. Host-address migration remains a separate operation.

Optional diagnostics use a distinct restricted reader identity. Read access does not authorize deployment, host changes or credential redistribution.

## Checks

```sh
bazel test //tools/vps-bootstrap:check //platform/tests:tests
```

Synthetic tests cover ownership refusal, partial copies, stable release identities, drain handoff, retry checkpoints and recovery. They do not establish live Tunnel connectivity, provider authentication, restored data completeness or successful delivery. The Linux image job additionally exercises isolated K3s SSA; the AppArmor parser check compiles the policy without loading it.

`tests/test_converge.py` runs the converge on a synthetic host with a simulated systemd and K3s: a host before the
slots, an A/B host with an older connector, changed slot units applied through the other slot, the no-op, a checksum
mismatch, a K3s pin that skips a minor or goes back, a K3s unit or configuration unlike the bundle's, the order (the
single unit stops only after slot `a` is healthy, K3s moves only after the connector converged), a rollback at each step
before K3s (a slot still restarting after its wait among them, and one restarting once that converges), K3s left on its
pinned build when a later step fails (its restart failing, interrupted or cut off before it or before the run noted its
invocation, the earlier build started again just before the write, and a pinned binary whose Node still runs the earlier
build), no rollback restarting a K3s that started on the pin (a slow API answer, a slow start, a systemd that cannot
say) but one that stopped, the K3s build taken from the binary (a failed write, a build changed during review), a later
pin after a kept K3s, a converged host whose Node the API cannot name, converge records from other bundles or not root's
0600, recovery's builds and when it reads the record, a rollback that reloads the observer profile, a run cut off after
it converged, a drop of the copies cut off part-way, a host installed before the bridge moving to it (the Python
helper retired, the directories' owners, the history and marker, no slot switch, and a failing move putting the earlier
helper back), and the helper kept out of the run's way (a helper running at the check, one started since that already
staged a build and its pending run, which stay as it left them, and a run cut off during its downloads, whose
`--rollback` starts the watch again). `connector-upgrade/*_test.go` run the helper on a fake host (each refusal, the
confirmed switch, each rollback and its previous binary, the attempt budget, replays, unsafe request files and each
interrupted phase) and compare its files with the contract's fixtures. The [clean-host drill](drill/README.md) runs it
on a real host reshaped to the layout before the slots, failing it before and after the single unit stopped and killing
one run for `--rollback` to finish, and checks there that converge reads K3s's systemd invocation as its rollback needs
(kept by a `daemon-reload`, new after a restart).
