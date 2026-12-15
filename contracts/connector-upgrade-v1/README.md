# Connector upgrade v1

How the VPS release daemon asks root on its host to run a new build of the platform connector (cloudflared), and how
root answers. The daemon runs in the cluster as an unprivileged user; root's upgrade helper
([tools/vps-bootstrap/connector-upgrade](../../tools/vps-bootstrap/connector-upgrade), a static Go binary the bootstrap
bundle carries) runs on the host when the daemon's request changes (the `cloudflared-platform-upgrade.path` watch).
The helper switches between the two connector slots, new connection first, and only keeps a build the daemon confirms.

Implementations: the helper (writer of status, history and marker readers), the daemon's
[connector.py](../../platform/src/personal_cloud/deployment/connector.py) (writer of requests), the installer and
converge ([cluster.py](../../tools/vps-bootstrap/cluster.py): directories, marker, the first history and converge's
check against it), the installer, converge and recovery's side of the host lock
([host.py](../../tools/vps-bootstrap/host.py)), and the clean-host drill's bridge case
([connector_bridge.py](../../tools/vps-bootstrap/drill/connector_bridge.py)).

## Files

Under `/var/lib/personal-cloud/connector-upgrade/` on the host:

| Path | Owner, mode | Written by | Read by |
| --- | --- | --- | --- |
| `request/` | the daemon's user (10001), 0700 | the installer or converge | the daemon (mounted read-write) |
| `request/request.json` | the daemon's user, 0600 | the daemon, in one rename | the helper |
| `status/` | root, the daemon's group, 0750 | the installer or converge | the daemon (mounted read-only) |
| `status/protocol` | root, 0644 | the installer or converge, once the watch runs | the daemon |
| `status/status.json` | root, 0644 | the helper | the daemon |
| `state/` | root, 0700 | the installer or converge | root only |
| `state/committed.json` | root, 0600 | the installer, converge and helper | the helper |
| `state/run.json` | root, 0600 | the helper; the converge drops its pending run | the helper, the converge |

Beside it, `/var/lib/personal-cloud/host.lock` (root, 0644, empty) is the shared host lock (rule 8), and
`/var/lib/personal-cloud/converge/` is converge's working directory, there only while a converge runs or awaits its
`--rollback`.

Every JSON file is canonical: keys sorted, no spaces, one trailing newline (Python's
`json.dumps(sort_keys=True, separators=(",", ":"))`, Go's encoder over fields in key order).

- **Marker** (`status/protocol`): exactly `connector-upgrade-v1\n`. Without it the daemon leaves the host alone: a host
  converge has not moved to the bridge yet (its directories may exist, created by kubelet for the daemon's mounts, but
  root's and unusable).
- **Request**: `confirm`, `nonce`, `protocol`, `request_id`, `sha256`, `version`, all strings, no other key, at most
  1024 bytes. `version` is a connector release (`20YY.M.P`), `sha256` its linux-amd64 binary's digest, `request_id` the
  daemon's identity for one release and build (UUID form), `nonce` 32 hex digits the daemon picks per request,
  `confirm` empty or the helper's root nonce echoed back. The helper reads it through `openat` with `O_NOFOLLOW`,
  then `fstat`: a regular file with one link, the daemon's user's, within the size cap; anything else is refused unread
  (`REQUEST_UNSAFE`, `REQUEST_TOO_LARGE`, `REQUEST_MISSING`, `REQUEST_INVALID`).
- **Status**: all 13 fields always present (`active_slot`, `attempts`, `code`, `committed_sha256`, `committed_version`,
  `nonce`, `phase`, `protocol`, `request_id`, `root_nonce`, `sha256`, `state`, `version`); `attempts` is a number, the
  rest strings. `nonce` echoes the request's; `root_nonce` is set only while the helper waits for confirmation. A
  `HOST_BUSY` answer (rule 8) leaves every field but `protocol`, `state` and `code` empty and `attempts` 0.
- **History** (`state/committed.json`): `{"committed": [{"sha256", "version"}, ...], "protocol"}`, oldest first,
  versions strictly rising, at most eight. The installer and converge write the build they put in place; recovery also
  accepts every build it names.
- **Run state** (`state/run.json`): `{"attempts": [{"count", "sha256", "version"}, ...], "pending", "recent": [status,
  ...]}`; `pending` is `null` or the run in progress (`phase`, `previous` and `target` slot, the `request`). Converge,
  which stops the watch first, sets a pending run to `null` and keeps the rest: it put its own connector in
  place, and the next run must not put back the slot that run started from.

## States

| `state` | `phase` | Meaning |
| --- | --- | --- |
| `pending` | `staging` | downloading and checking the build into the inactive slot |
| `pending` | `gating` | the new slot started; its health gate runs |
| `pending` | `confirming` | the new slot alone runs (the old one stopped); waiting for the daemon's echo of `root_nonce` |
| `pending` | `committing` | confirmed; units, marker, compatibility copy and history move to the new slot |
| `committed` | | `SWITCHED`, or `ALREADY_ACTIVE` when the active slot already runs the build |
| `rolled_back` | | back on the previous slot: `HEALTH_<reason>`, `UNCONFIRMED`, `UNCONFIRMED_PREVIOUS_UNHEALTHY`, `INTERRUPTED` |
| `refused` | | nothing ran: `DOWNGRADE`, `SHA_CONFLICT`, `ATTEMPTS_EXHAUSTED`, a request or history problem, or `HOST_BUSY`: another party holds the host (rule 8), nothing read, retryable |
| `failed` | | the helper could not finish (download, checksum, staging, its own state), `HOST_LOCK_INVALID` (the lock file is missing or not root's regular file; not retryable, rule 8), or `TARGET_SLOT_RUNNING`: the inactive slot's unit runs while the active slot fails one look of the health gate (stopped, or restarting in a crash loop) |

## Rules

1. **Handshake before ready.** The daemon asks at its release's `connector` checkpoint, after the release activated and
   before it is `ready`, while the deploy client still polls. The helper stops the old slot only after the new one
   passed the health gate (`/ready` 200 and at least two tunnel connections), then publishes `pending`/`confirming`
   with a fresh `root_nonce`. The daemon writes it into `confirm` only after an authenticated machine request reached
   it after it saw that status: a request through the new connector. Without the echo within the confirmation window
   the helper puts the previous slot back (`UNCONFIRMED`). The daemon never holds a release on the bridge.
2. **Monotonic builds.** A request below the last committed version is `DOWNGRADE`; the last committed version with
   another digest is `SHA_CONFLICT`. Versions compare by their numbers, part by part, so `2026.9.01` is `2026.9.1`.
   Only root writes the history. Converge holds its own connector pin to the same
   rule before it changes anything: a pin below the history's newest build is
   `CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED`, its version with another digest
   `CONVERGE_CONNECTOR_SHA_CONFLICT_REVIEW_REQUIRED` (a later bundle, or a review, decides). No history (the file or
   `state/` missing) is no constraint; any other path the helper would not read (`state/` or the file a link, not a
   directory or not a regular file), a file that is not root's 0600 regular file within 64 KiB, or one not in this
   contract's form is `CONVERGE_CONNECTOR_HISTORY_INVALID`. Both sides answer `fixtures/history-cases.json` alike.
3. **Attempt budget.** Only health-gate rollbacks count against a build: after three, its requests are
   `ATTEMPTS_EXHAUSTED`. An unconfirmed rollback does not count; a newer build has its own budget.
4. **Previous good binary.** Staging renames the slot's binary to `cloudflared.previous` before the new one takes its
   place, and every rollback renames it back; a commit removes it, the previous slot keeping the last good build. The
   slot runs nothing then: a unit left running there is stopped first only while the active slot passes one look of
   the health gate, and otherwise (the active slot stopped, or restarting in a crash loop, which systemd reports as
   running) the run is `failed`/`TARGET_SLOT_RUNNING`, since the target may be the only connector that serves; the
   candidate restarts, so only the staged binary answers the health gate.
5. **Replays.** A request whose `request_id` the helper already answered republishes that answer and runs nothing.
6. **Interruptions.** A run cut off while pending is finished by the next run before it reads a request: forward when it
   was `committing`, otherwise back to the previous slot (`INTERRUPTED`).
7. **Bounds.** The helper's unit has `TimeoutStartSec=480`, a start limit (six starts in ten minutes), and a sandbox
   that may write only the connector directory and `status/` and `state/`; the helper's own deadline is 420 s. One
   release's request starts the helper at most three times: its first write and at most two nudges, 30 s apart and
   only while no status stands or the idle helper's answer names another request it read. The confirmation echo is
   written while the helper runs and starts it only if the helper already ended (its confirmation wait just ran out),
   a run that only republishes its answer; such a request started it once before. So two releases in a row stay
   within the limit; a start past it fails the watch until the converge or `systemctl reset-failed` on both units.
   A `HOST_BUSY` answer names no request, so the daemon writes its request again within the same nudges. The daemon
   waits at most 540 s, and moves on 30 s after its last nudge while the idle helper still has not answered (a watch
   the limit stopped hears nothing), or 30 s after its write when the helper answered that it could not read a file or
   failed without reading it (`HOST_LOCK_INVALID` among them, rule 8).
8. **Shared host lock.** The helper, converge, the installer and recovery each hold `/var/lib/personal-cloud/host.lock`
   while they change the host, so none moves the connector or K3s under another. The installer, converge and recovery
   create it when missing (root, 0644, empty). Every party opens it read-only (`O_RDONLY`, `O_NOFOLLOW`, `O_CLOEXEC`,
   so no child inherits it), checks with `fstat` that it is a regular file root owns, and takes `flock(LOCK_EX |
   LOCK_NB)`: nobody waits for it. The helper takes it first and holds it for its whole run; taken, or with converge's
   working directory present, it answers `refused`/`HOST_BUSY` (`fixtures/status-busy.json`) without reading the
   request or writing its history or run state, and the daemon treats that answer as retryable (rule 7), never as an
   unreadable request. Converge holds it for a run and a `--rollback` alike, and is refused before any change while it
   is taken (`CONVERGE_HOST_BUSY`); it then waits at most 15 s for a helper that started meanwhile, which finds the
   lock taken and exits at once, so neither waits on the other. The installer and recovery are refused the same way
   (`BOOTSTRAP_HOST_BUSY`, `RECOVERY_HOST_BUSY`). A lock file that is missing or not root's regular file makes the
   helper answer `failed`/`HOST_LOCK_INVALID`, which is not retryable: the daemon treats it like an unreadable request
   and moves on 30 s after its write (rule 7). Only a deletion or tampering leaves the lock missing; the next install,
   converge or recovery makes it again, never the helper, whose sandbox cannot write there. Handing a held lock to a
   child (a `--lock-fd` option) is not part of v1.
9. **Fixed environment.** The helper runs only `/usr/bin/systemctl`, by that path, with `PATH=/usr/sbin:/usr/bin:/sbin:
   /bin` as its whole environment; its unit sets the same `PATH`. Converge sets that `PATH` before anything else, every
   program it runs gets that `PATH` (with `LANG`) as its whole environment, and it runs `/usr/bin/systemctl` by path,
   the observer profile's checks included. The installer and recovery start their programs with the same environment.

## Fixtures

`fixtures/` holds the canonical bytes: two requests (`request.json`, and `request-confirm.json` with the echo), one
status per kind (`status-*.json`, `status-busy.json` the busy answer), a history (`committed.json`), run states
(`run-pending.json` while confirming, and `run-settled.json`, the same after the converge dropped the pending run), the
marker (`protocol`) and the health gate's vectors (`health-cases.json`: how tunnel connections are counted, and what
one look at a slot answers). The history cases (`history-cases.json`) give a history's raw text (or `null`: none on
the host) and a build, and the answer: `""` (admitted), `DOWNGRADE`, `SHA_CONFLICT` or `HISTORY_INVALID`; the
helper's `ParseHistory` and monotonic check and converge's parser and check answer every one alike, zero-padded
versions included. The digests are of synthetic strings, never a real build's. The helper's Go tests compare the bytes
it writes with these; the daemon's tests (`//platform/tests/deployment:deployment_test_connector`) and the installer's
(`//tools/vps-bootstrap/tests:test_connector_health`) read and write them back byte for byte.

Changing a field, a state or a rule is a new `connector-upgrade-v2` beside this one.
