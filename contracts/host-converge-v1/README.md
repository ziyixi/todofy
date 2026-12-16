# Host converge v1

How GitHub asks root on the VPS host to converge its host components (K3s, the connector slots and units, the upgrade
bridge's helper, the observer AppArmor profile and the host agent itself) without anyone logging in, and how root
answers. Only one job may sign such a request: the `intent` job of the reusable workflow `vps-host.yml`, called by
`ci.yml` on `main` in the `production` environment. It signs a canonical *intent* (which bundle, from which commit, in
which order) by asking GitHub Actions for an OIDC token whose audience is the intent's SHA-256. The release daemon only
carries the intent, the token and the bundle into a request directory; root's **host agent**
([tools/vps-bootstrap/host-agent](../../tools/vps-bootstrap/host-agent), a static Go binary) checks all three against
the trust policy installed on the host and its own records, then runs the bundle's converge with the shared host lock
held, and writes the answer where the daemon and the observer read it.

Implementations: the host agent (`run`, `recover`, `verify`, `arm`, `selftest`), the bundle's converge
([converge.py](../../tools/vps-bootstrap/converge.py), the interface in [Converge](#converge)), the bundle tar
([bundle_tar.py](../../tools/vps-bootstrap/host-bundle/bundle_tar.py)) and its image
([bundle_image.py](../../tools/vps-bootstrap/host-bundle/bundle_image.py), published by CI's `VPS bundle publish`), the
intent script ([host_intent.py](../../tools/vps-bootstrap/host-bundle/host_intent.py), the `intent` job of
[vps-host.yml](../../.github/workflows/vps-host.yml), whose `converge` job only reads it back with `verify`), the
release daemon's messenger ([host_converge.py](../../platform/src/personal_cloud/deployment/host_converge.py),
[The daemon's side](#the-daemons-side)), and the `host-arm` Job of Private administration
([private-admin.yml](../../.github/workflows/private-admin.yml)). The bootstrap bundle carries the agent, and every
converge installs its files; only an arm enables its units, so a host the `host-arm` Job never armed does not run it
(the clean-host drill arms its own disposable host).

## Files

Under `/var/lib/personal-cloud/host-converge/` on the host:

| Path | Owner, mode | Written by | Read by |
| --- | --- | --- | --- |
| `request/` | the daemon's user (10001), 0700 | the arm; converge, when absent | the daemon (mounted read-write) |
| `request/bundle.tar` | the daemon's user, 0600 | the daemon, before `request.json` | the agent |
| `request/request.json` | the daemon's user, 0600 | the daemon, in one rename | the agent |
| `request/echo.json` | the daemon's user, 0600 | the daemon, in one rename | the agent |
| `status/` | root, the daemon's group, 0750 | the arm; converge, when absent | the daemon and the observer (mounted read-only) |
| `status/protocol` | root, 0644 | the arm, as its last write | the daemon, the observer |
| `status/status.json` | root, 0644 | the agent | the daemon, the observer |
| `status/arm.json` | root, 0644 | the arm | the observer |
| `status/arm-refusal.json` | root, 0644 | a refused arm only | the observer |
| `state/` | root, 0700 | the arm; converge, when absent | root only |
| `state/agent.json` | root, 0600 | the agent (the arm resets parts of it) | the agent |
| `state/armed.json` | root, 0600 | the arm | the agent, converge |
| `state/installed.json` | root, 0600 | the arm, converge | the arm, converge |
| `state/stage/<name>/` | root, 0700 | the agent, the arm | converge (its `bundle/`) |

Beside them: the shared host lock `/var/lib/personal-cloud/host.lock` ([connector-upgrade-v1 rule
8](../connector-upgrade-v1/README.md#rules)); converge's working directory `/var/lib/personal-cloud/converge` (called
STATE below); the agent `/usr/local/libexec/personal-cloud/host-agent` (root, 0755) and its trust policy
`/usr/local/libexec/personal-cloud/host-agent-policy.json` (root, 0644); and three units in `/etc/systemd/system`
(root, 0644): `host-converge.path`, `host-converge.service` and `host-converge-recover.service`
([Units](#units)).

The marker `status/protocol` is exactly `host-converge-v1\n`. It is the arm's last write, so it means "armed": the
daemon leaves a host without it alone (`UNARMED`).

The release daemon's pod mounts the directory itself, never one of its children: read-write for `request/` and a
second time read-only for `status/` (the children's owners and modes decide the rest). On a host no converge or arm
has reached, kubelet creates that directory for the pod (`DirectoryOrCreate`): root's, 0755, empty, which is exactly
the layout's own entry, so converge and the arm take it and add the children. A converge rollback keeps that directory
(empty, root's, 0755) even when its own run made it, since the pod may have mounted it meanwhile, and takes away only
the children it made. Children with any other owner or mode stop converge
(`CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`). The pod starts in every order: before the directories exist, after them, or
on a host that never gets them.

### The daemon's side

The daemon ([platform deployment README](../../platform/src/personal_cloud/deployment/README.md#host-converge)) starts
an attempt only on an armed host, with no release unfinished and the newest ready, when the stored intent came from the
release whose Newsletter and platform images run (`INTENT_NOT_CURRENT` otherwise), and after a stalled code only for
another intent or a new sign of life from root (`status.json` or `arm.json` changed). It drains Newsletter under
`host-<request_id>`, the caller's request ID (`NEWSLETTER_ACTIVE` when tracked work outlasts 60 s), fetches the blob
within 300 s, writes `bundle.tar` and then `request.json`, and holds releases. The `request_id` in `request.json` is a
fresh UUID4 the daemon makes for every attempt, never the caller's, so no answer root stored or still shows for an
earlier request passes for this one. Until 120 s after the write it waits for a status naming that ID, or a new one
naming none (root's `received`, or an answer root gave before it read the request, such as `HOST_BUSY`,
`HOST_LOCK_INVALID`, `AGENT_CONFIG_INVALID` or a `REQUEST_*` code), which ends the attempt with its code when it is
final; with nothing by then it ends `HOST_AGENT_UNRESPONSIVE`. With no final answer 3000 s after the write it ends
`HOST_CONVERGE_STALLED`. A deadline counts before anything root writes at that moment: a `received` after it neither
moves the attempt on nor extends the hold, and no nonce is echoed once the hold may have ended, so root answers
`TRANSPORT_UNCONFIRMED` and changes nothing. It echoes root's nonce once an authenticated machine request reached it
after it saw that nonce, so the caller that waits for the result (the converge job) must poll the daemon well within the
agent's echo wait. It never deletes `bundle.tar`, `request.json` or `echo.json`; only a staged request it recorded as
sent but never renamed in (it stopped in between) is dropped once the 120 s have passed, since root never saw it.

Root's JSON files (status, arm report, refusal, state) are canonical: keys sorted, no spaces, one trailing newline
(Go's encoder over fields in key order; Python's `json.dumps(sort_keys=True, separators=(",", ":"))`). Files the
daemon writes need only be one JSON object with exactly their keys.

## Intent

The intent is seven keys, and its bytes are part of what is signed:

| Key | Value |
| --- | --- |
| `schema_version` | the integer 1 |
| `epoch` | an integer, 1 or more: the trust policy's epoch at that commit |
| `repository_id` | a string of decimal digits, no leading zero, at most 20: GitHub's numeric repository ID |
| `source_sha` | 40 lowercase hex digits: the `main` commit |
| `sequence` | an integer, 1 or more: the commit's position on `main`'s first-parent chain (`git rev-list --count --first-parent`) |
| `bundle_sha256` | 64 lowercase hex digits: the SHA-256 of `bundle.tar` |
| `bundle_bytes` | an integer, 1 to 134217728 (128 MiB): the size of `bundle.tar` |

**Canonical bytes.** Exactly one JSON object, keys in byte order, no whitespace anywhere (no trailing newline), integers
as plain decimal digits (no sign, leading zero, fraction or exponent) and at most 2^53 − 1, strings without escapes.
Python: `json.dumps(intent, sort_keys=True, separators=(",", ":")).encode()`; Go: `json.Marshal` of a struct whose
fields are in key order. The agent's decoder is strict: it decodes, checks the key set exactly (case-sensitive), every
value's type and range, then encodes again and requires the same bytes. Anything else is `INTENT_INVALID`
(`fixtures/intent-cases.json`).

**Audience.** `host-converge-v1:` followed by the lowercase hex SHA-256 of the intent bytes, exactly as received. The
token must carry exactly this `aud`; it proves only this intent.

## Requests

The daemon writes `bundle.tar` first, then `request.json`:

- **Request** (`request.json`, at most 16 KiB): `intent` (the intent bytes as a JSON string, at most 1 KiB),
  `protocol` (`host-converge-v1`), `request_id` (a lowercase UUID version 4, new for every attempt) and `token` (the
  compact token, at most 8 KiB, only `A–Z a–z 0–9 - _ .`). No other key. Otherwise `REQUEST_INVALID`.
- **Bundle** (`bundle.tar`): exactly `bundle_bytes` long. Missing or shorter is `BUNDLE_INCOMPLETE` (`bundle_size`;
  the daemon may still be writing it); longer is `BUNDLE_INVALID` (`bundle_size`), another SHA-256 `BUNDLE_INVALID`
  (`bundle_digest`). `verify` answers a short, long or changed bundle the same way.
- **Echo** (`echo.json`, at most 512 bytes): `nonce` (32 lowercase hex digits), `protocol`, `request_id`. The daemon
  writes it only after an authenticated machine request reached it through the connector after it saw a status with
  that `root_nonce` ([Run](#run) step 11, and [Converge](#converge)).

**Every file the daemon writes is read the same way** (`fixtures/request-file-cases.json`): opened through the
directory's descriptor with `O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC`, then `fstat` on that descriptor must show a regular
file with one link, owned by the daemon's user, within its cap. A symlink, FIFO, device, directory, hard link or a
file of another owner is `REQUEST_UNSAFE`; over the cap `REQUEST_TOO_LARGE` (the bundle: `BUNDLE_INVALID`); an empty
request `REQUEST_INVALID`; a missing request `REQUEST_MISSING`. Nothing is read past the cap.

## Token

The token is a GitHub Actions OIDC token: a compact JWS, three base64url segments without padding. The agent verifies
it with the **installed** trust policy, never the one the new bundle carries, and checks in this order; the first
failing check is the answer and its `detail` (`fixtures/token-cases.json`):

1. **Syntax** (`token_syntax`): three segments of strict base64url, a header and a payload that are each one JSON
   object without duplicate keys, string claims where this list names strings, integer `iat`.
2. **Algorithm** (`alg`): the header's `alg` is `RS256` and nothing else (`none`, `HS256`, `RS384`, … refused). A
   header naming `crit`, `jku`, `jwk`, `x5u` or `x5c` is refused too (`header`).
3. **Key** (`kid`): the header names a `kid`. The keys come from GitHub's JWKS
   (`https://token.actions.githubusercontent.com/.well-known/jwks`), fetched online for each run over TLS with the
   system roots, no proxy, no redirect, at most 64 KiB and short timeouts. A fetch or a key set that fails is
   `INTENT_KEYS_UNAVAILABLE` (retryable); a `kid` the set lacks is `INTENT_KEY_UNKNOWN` (after a key rotation, the
   next platform release signs a new intent). Only RSA keys of 2048 to 4096 bits with an odd modulus, exponent 65537,
   no `alg` or `RS256`, no `use` or `sig`, and a string `kid` are usable; others are skipped. Duplicate `kid`s make the
   set unusable (`fixtures/jwks-cases.json`).
4. **Signature** (`signature`): RSASSA-PKCS1-v1_5 with SHA-256 over the first two segments as received.
5. **Claims**, each equal to the policy's value: `iss`, `aud` (the [audience](#intent), a string, never a list),
   `repository_id` (the intent's `repository_id` too), `repository`, `job_workflow_ref`, `workflow_ref`, `ref`,
   `ref_type`, `environment` (a claim the token lacks reads as `""`), `event_name` (one of the policy's),
   `runner_environment`; then `sha` and `job_workflow_sha` both equal the intent's `source_sha` (`source_sha`), and
   `iat` is at most the policy's `max_iat_ahead_seconds` (300) after the host's clock (`iat`). Every failure is
   `INTENT_INVALID` with the claim's name as `detail`.

After staging, the bundle's `manifest.json` names the same `source_sha` (`BUNDLE_INVALID`, `manifest_source_sha`), so
`sha`, `job_workflow_sha`, the intent and the manifest name one commit.

**`exp` and `nbf` are not checked.** Here the token is a signed statement that the `intent` job on `main` issued this
intent, not a bearer credential that grants access: its audience is unique to one intent, so no other relying party
takes it, and holding it gives nothing but the request it already names. Its freshness and order come from the
intent's `(epoch, sequence)` and root's floor ([Order](#order)), not from its lifetime, so a request that waited for a
busy host still runs. A token is therefore public data: nothing in the protocol masks it (the `intent` job passes it
on as a job output, which a masked value cannot be), and a copy of it can only repeat its own intent, which the floor
and the replay record answer. A job that only hands its tokens to its own host, as the clean-host drill does, may
mask them in its log; that changes nothing here.

## Trust policy

One JSON object, all keys required, no other (`fixtures/policy-production-test.json`,
`fixtures/policy-drill-test.json`; refusals in `fixtures/policy-cases.json`):

`schema_version` (1), `protocol` (`host-converge-v1`), `kind` (`production` or `drill`), `epoch` (an integer, 1 or
more), `issuer` (`https://token.actions.githubusercontent.com`), `jwks_url`
(`https://token.actions.githubusercontent.com/.well-known/jwks`), `repository` (`owner/name`), `repository_id`
(digits), `job_workflow_ref`, `workflow_ref`, `ref`, `ref_type` (`branch`), `environment`, `event_names` (sorted,
unique), `runner_environment` (`github-hosted`), `max_iat_ahead_seconds` (1 to 300).

The kind fixes the rest, so a policy of one kind can never accept the other kind's tokens:

| | `production` | `drill` |
| --- | --- | --- |
| `job_workflow_ref` | `<repository>/.github/workflows/vps-host.yml@refs/heads/main` | `<repository>/.github/workflows/vps-drill.yml@<ref>` |
| `workflow_ref` | `<repository>/.github/workflows/ci.yml@refs/heads/main` | the same as `job_workflow_ref` |
| `ref` | `refs/heads/main` | one `refs/heads/…` branch |
| `environment` | `production` | `""` (the drill job has none) |
| `event_names` | `["push", "workflow_dispatch"]` | a non-empty subset of `push`, `schedule`, `workflow_dispatch` |

A policy file that breaks any of this is `POLICY_INVALID`; installed on the host, the agent answers
`HOST_STATE_INVALID`. The production policy is the committed
[trust-policy-production.json](trust-policy-production.json), in root's canonical bytes, the one reviewed home of the
repository's numeric ID and the policy's epoch. `tools/vps-bootstrap/bundle_agent.py --repository-id <id>` writes it for
the repository `config/cloud.toml` names, keeping the committed epoch unless `--epoch` raises it (a lower one is
refused); `tools/vps-bootstrap/tests/test_bundle_agent.py` checks the committed bytes are that rendering, and the
agent's own parser reads them (`host-agent/production_policy_test.go`). A move to another repository rewrites it
([rebuild step 2](../../docs/rebuild.md#2-填两份配置)). The bundle carries it as `trust-policy.json`, and the bundle
build itself refuses a policy of any other kind (`TRUST_POLICY_NOT_PRODUCTION`) or of another repository than
`config/cloud.toml`'s (`TRUST_POLICY_REPOSITORY_MISMATCH`), so no bundle ships a drill policy. The ID, which no offline
check knows, is checked against the running repository's on every clean-host drill run
(`DRILL_REPOSITORY_ID_MISMATCH`). The clean-host drill renders a drill policy for its own repository, branch and event
and puts it in its copy of the bundle in place of the production one
([agent_inputs.py](../../tools/vps-bootstrap/drill/agent_inputs.py)), so no production policy is ever installed on its
runner. The installed policy's `kind` never changes on a host, and it is replaced only by a higher `(epoch, sequence)`.
The fixtures' repository and ID are synthetic.

## Bundle

`bundle.tar` is the bootstrap bundle as one uncompressed tar, every entry under `bundle/` (the published image's only
layer; its entrypoint is `/bundle/installer/host-agent`). The agent copies it into its stage while hashing it, then
reads it as a stream; `verify` reads it the same way and writes nothing (`fixtures/tar-cases.json` describes each case
as entries, so every implementation builds the same tars):

1. A tar that does not parse to its end is `BUNDLE_INVALID` (`tar_format`). Only regular files and directories: a
   symlink, hard link, character or block device, FIFO, sparse or global header entry is `entry_type`.
2. Every name is `bundle/` or `bundle/` and a relative path: no absolute path, no `..` or `.` component, no empty
   component, no backslash or control character, at most 16 components and 255 bytes (`entry_path`); no name twice
   (`entry_duplicate`); a file's mode has no setuid, setgid or sticky bit (`entry_mode`). Owners, times and other
   header fields are ignored: files are written root-owned, 0755 when any execute bit is set and 0644 otherwise,
   directories 0755, nothing outside the stage.
3. At most 4096 entries (`entry_count`), each file at most 128 MiB (`entry_size`).
4. `bundle/manifest.json` (at most 1 MiB) is one JSON object with `schema_version` 1, `source_sha` and `files` (path
   relative to `bundle/` → SHA-256); other keys are read as the installer reads them (`manifest_missing`,
   `manifest_invalid`). Every other file is listed there (`entry_unlisted`), every listed file is present
   (`entry_missing`), and each file's SHA-256, computed while it is written, is the listed one (`entry_digest`).
   A directory that holds no listed file is `entry_unlisted` too.
5. `bundle/sequence.json` is listed and is exactly `{epoch, protocol, sequence, source_sha}` equal to the intent's
   (`sequence_mismatch`; malformed: `sequence_invalid`). `bundle/trust-policy.json` is listed, a valid policy
   (`policy_invalid`) of the installed policy's kind (`policy_kind`) and the intent's epoch (`policy_epoch`).
6. **Target T.** The lowercase hex SHA-256 of the canonical JSON object that maps each of these manifest paths to its
   listed SHA-256: `versions.json` (the K3s and connector pins), `units/cloudflared-platform@.service`,
   `units/cloudflared-platform-upgrade.path`, `units/cloudflared-platform-upgrade.service`, `installer/connector-upgrade`,
   `installer/host-agent`, `trust-policy.json`, `units/host-converge.path`, `units/host-converge.service`,
   `units/host-converge-recover.service`, `units/personal-cloud-systemd-observer-v1`, `units/k3s.service` and
   `units/k3s-config.yaml`. A missing one is `BUNDLE_INVALID` (`target_component_missing`). Most commits change none of
   them, so most intents name a T the host already converged to (`fixtures/target-cases.json`).

## Order

Order is `(epoch, sequence)`, compared as a pair (`fixtures/floor-cases.json`):

- **Floor.** Root keeps a floor: the `(epoch, sequence)`, `source_sha`, `bundle_sha256` and T of the last intent that
  ended `CONVERGED` or `ALREADY_CONVERGED`. Only those raise it; an arm sets it to the largest of its image's, the
  agent's and armed records' and the converge marker's, and never lowers it. The effective floor is the larger of
  `state/armed.json`'s and `state/agent.json`'s.
- An intent below the floor (`below_floor`) or below the installed policy's epoch (`epoch_below_policy`), or at the
  floor's `(epoch, sequence)` or one root already admitted (the last 32 admitted, `seen`) with another `source_sha` or
  `bundle_sha256` (`sequence_conflict`), is `BUNDLE_ROLLBACK`. An armed floor records no bundle, so only its
  `source_sha` is compared. Re-running an old `main` run only yields its old sequence. Every other admitted intent is
  added to `seen`.
- A rewritten `main` history moves on through a reviewed change that raises the policy's epoch; nothing clears root's
  records for it.

## Run

`host-converge.path` starts `host-agent run` whenever `request/request.json` changes. In order:

1. Open the host lock read-only (`O_RDONLY | O_NOFOLLOW | O_CLOEXEC`), require root's regular file (else
   `HOST_LOCK_INVALID`), `flock(LOCK_EX | LOCK_NB)`: taken is `HOST_BUSY`. The lock is held to the end of the run.
2. Publish `received`.
3. If STATE is there, finish it first ([Interruptions](#interruptions)).
4. Read `request.json` and decode the intent strictly; the audience follows from its bytes.
5. **Replay**: an answer stored for this `(request_id, audience)` is published again and nothing runs.
6. **Lockout**: a locked host answers `HOST_REVIEW_REQUIRED`, naming the lockout. An agent already asked to stop
   (a SIGTERM that reached it at any point of the run, step 3's rollback included) answers `TRANSPORT_UNCONFIRMED`
   (`interrupted`) and starts nothing. A `request_id` that names a stage root keeps (the last converged one or a
   pending run's) is `REQUEST_INVALID` (`request_id`): a kept stage is never refilled.
7. Verify the token ([Token](#token)) with the installed policy (unreadable: `HOST_STATE_INVALID`).
8. Copy `bundle.tar` into a new root-only stage while hashing it, check its size and SHA-256, and extract it
   ([Bundle](#bundle)).
9. Check the manifest, `sequence.json` and the bundle's policy against the intent, then the [order](#order).
10. Compute T and check its [budget](#budgets).
11. **Pre-change echo**: publish `echoing` with a fresh 32-hex `root_nonce` and wait (120 s by default, [Units](#units))
    for `echo.json` to name this request and that nonce. Without it, `TRANSPORT_UNCONFIRMED` (retryable): nothing
    changed.
12. Record the pending run in `state/agent.json`, publish `converging`, and run the stage's converge
    ([Converge](#converge)). A converge that cannot start (its interpreter or its pipe) ran nothing: the answer is
    `HOST_STATE_INVALID` (`converge_start`), the pending run is cleared and no budget is spent.
13. A SIGTERM to the agent (the unit's `TimeoutStartSec` or a stop) is forwarded to converge once; the agent keeps
    waiting for converge's final line, which a rollback still prints. One that reaches converge before it changed
    anything answers `TRANSPORT_UNCONFIRMED` (`interrupted`) as in step 6 ([Answers](#answers)); one that reaches it
    once its outcome is decided changes nothing on that line.
14. Map converge's final line to an answer ([Answers](#answers)); update the floor, the budgets, `seen`, the stages, the
    replay record and the retry streak; end the pending run; publish the answer. Only the answer that finishes a
    pending run ends it: one that ends `CONVERGE_ROLLBACK_INCOMPLETE` with STATE still there stays recorded for the
    arm, and no other request's answer touches it.
15. **Connector fallback**: if the active slot's connector unit does not run (`inactive`, `failed`, or `activating`
    between automatic restarts: SubState `auto-restart` or `auto-restart-queued`) and the other slot's binary is a
    build the bridge's committed history names, start the other slot, once.

Steps 4 to 10 change nothing on the host but the stage. Status and state files are written to a temporary file in the
same directory, synced and renamed. The stage keeps only `bundle/` once extracted; only the current stage, the last
converged one and a pending run's are kept.

### Interruptions

STATE present when the agent starts means converge did not finish. If `state/agent.json` names the pending run whose
stage it was, the agent re-hashes that stage (`manifest.json` against its recorded digest, then every listed file) and
runs its converge with `--rollback` once (`rollback_tried`). That answers the pending run's request: `rolled_back` is
`ROLLED_BACK_INTERRUPTED`, `converged` (the run had converged and only its record was left) is `CONVERGED`, and
anything else, or STATE still there, is `CONVERGE_ROLLBACK_INCOMPLETE` (`fixtures/converge-results.json`, mode
`recover`); so is a pending run whose rollback was already tried. A stage that is gone or changed, and STATE without
a pending run of the agent's, are `STAGE_MISSING`. A stop that reaches the agent during this rollback is forwarded to
it and still stops the run (step 6). STATE gone with a pending run still recorded leaves nothing to finish: the record
is dropped. The same happens at boot: `host-converge-recover.service` runs `host-agent recover` when STATE is there,
after K3s, and then the connector fallback.

## Converge

The agent runs, with exactly the environment `PATH=/usr/sbin:/usr/bin:/sbin:/bin`, from the stage directory:

```text
/usr/bin/python3 -E -s <stage>/bundle/installer/converge.py --arm <state>/armed.json --intent <stage>/intent.json \
  --bundle <stage>/bundle --lock-fd 3 --echo-fd 4
/usr/bin/python3 -E -s <stage>/bundle/installer/converge.py --rollback --arm <state>/armed.json --lock-fd 3
```

- **`--lock-fd 3`** is the agent's descriptor of the host lock, already held. Converge checks that descriptor 3 is
  root's regular file and the same file (device and inode) as `/var/lib/personal-cloud/host.lock`, and does not take
  the lock again. The agent keeps its own descriptor; the lock is released when both are closed.
- **`--intent`** is the intent bytes, root-only, in the stage. **`--arm`** is the arm marker.
- **`--echo-fd 4`** is the post-change confirmation channel. Converge v2 asks for a confirmation by printing
  `{"event":"vps_host_converge","phase":"confirming","status":"waiting"}`; the agent publishes `confirming` with a fresh
  `root_nonce`, watches `echo.json` as in step 11, and writes the line `confirmed\n` to the pipe on descriptor 4 once
  the echo names this request and that nonce. Converge alone decides how long it waits (600 s) and rolls back without
  it (`CONVERGE_UNCONFIRMED`); the agent writes nothing else to the pipe and never reads converge's files.
- Converge prints progress lines and, last, one result line (at most 4 KiB): `{"event":"vps_host_converge","status":
  ...}` with `status` one of `converged`, `already_converged`, `rolled_back`, `refused`, `failed`, and `error_code` for
  the last three. Every converge of this contract writes and reads its STATE snapshot as `schema_version` 1.
- Converge on this path never opens the release daemon's ledger, and writes only the paths the service unit leaves
  writable ([Units](#units)).
- Every converge, on this path or run by hand, installs the agent's files from its bundle as the arm writes them (the
  agent, its policy and its three units, `state/installed.json`, and `host-converge/` itself, root's 0755, with
  `request/`, `status/` and `state/` when absent; one already there with another owner or mode stops the run,
  `CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`), reloads systemd when a unit changed and checks the agent it installed; it
  never enables, disables or starts a unit of the agent. Only an arm does, so a host a converge put the agent on stays
  unarmed (no `status/protocol`) until an arm.
- What it installs follows the bundle's `(epoch, sequence)` against `installed.json`'s, as the arm's rule: a higher
  bundle replaces the recorded files (and `installed.json` only when they differ, so a newer bundle with the same agent
  still answers `already_converged`), a lower one keeps them, and the same point must name the same files
  (`CONVERGE_AGENT_POINT_CONFLICT`); without a record, a file already there must be the bundle's
  (`CONVERGE_AGENT_REVIEW_REQUIRED`). The installed policy keeps its kind and never goes to a lower epoch
  (`CONVERGE_POLICY_KIND_CHANGED`, `CONVERGE_POLICY_EPOCH_LOWER`). A new agent build answers `selftest` with the
  bundle's policy before it replaces the installed one; after a run that changed the host the installed agent answers
  `selftest` with the installed policy and, on an armed host, `host-converge.path` is enabled and active and
  `host-converge-recover.service` enabled. A failed check (`CONVERGE_AGENT_SELFTEST_FAILED`, `CONVERGE_AGENT_INACTIVE`)
  rolls the run back, the agent's files with the rest.
- The converge marker (`/etc/rancher/k3s/personal-cloud-converge.json`) records the bundle's point: `epoch` and
  `sequence` (positive integers) and `source_sha`, the floor an arm takes when it rebuilds the agent's state
  ([Arm](#arm)).
- A bundle whose `sequence.json` carries the sentinel sequence 0 (a build without the sequence) is refused: converge
  answers `CONVERGE_BUNDLE_UNSEQUENCED`, and the agent refuses the bundle (`BUNDLE_INVALID`, `sequence_invalid`), as
  the arm refuses such an image (`ARM_BUNDLE_INVALID`, `sequence_invalid`).

## Answers

`status/status.json` always has all 13 fields (`fixtures/status-*.json`, `fixtures/status.schema.json`): `code`,
`detail`, `epoch`, `lockout`, `protocol`, `request_id`, `retry_streak`, `root_nonce`, `sequence`, `source_sha`, `state`,
`target`, `updated` (UTC, `YYYY-MM-DDTHH:MM:SSZ`). `epoch`, `sequence` and `retry_streak` are numbers, the rest
strings. `detail` is a fixed check name or converge's `error_code`, never file content. Intermediate states (`received`,
`echoing`, `converging`, `confirming`) have an empty `code`.

The codes are closed (`fixtures/codes.json`, every implementation compares its table with it). Each has a class and the
state it is published with:

| Class | Codes | Stored for replay | Effect |
| --- | --- | --- | --- |
| success | `CONVERGED`, `ALREADY_CONVERGED` | yes | raises the floor |
| counted | `ROLLED_BACK_HEALTH`, `ROLLED_BACK_INTERRUPTED`, `ROLLED_BACK_UNCONFIRMED` | yes | spends T's budget |
| terminal | `INTENT_INVALID`, `INTENT_KEY_UNKNOWN`, `BUNDLE_INVALID`, `BUNDLE_ROLLBACK`, `TARGET_EXHAUSTED`, `CONVERGE_REFUSED` and converge's review codes | yes | final for this intent |
| lockout | `CONVERGE_ROLLBACK_INCOMPLETE`, `CONVERGE_K3S_BINARY_REVIEW_REQUIRED`, `STAGE_MISSING`, `HOST_STATE_INVALID` | yes | every later request answers `HOST_REVIEW_REQUIRED` |
| retryable | `HOST_BUSY`, `REQUEST_MISSING`, `INTENT_KEYS_UNAVAILABLE`, `BUNDLE_INCOMPLETE`, `TRANSPORT_UNCONFIRMED`, `CONVERGE_UPGRADE_HELPER_RUNNING`, `CONVERGE_CLUSTER_UNAVAILABLE`, `BINARY_DOWNLOAD_FAILED` | never | host unchanged; send again |
| rejected | `REQUEST_UNSAFE`, `REQUEST_TOO_LARGE`, `REQUEST_INVALID` | never (nothing names it) | the daemon's file is unusable |
| locked | `HOST_REVIEW_REQUIRED` | never | the lockout stays until an arm clears it |
| host | `HOST_LOCK_INVALID`, `AGENT_CONFIG_INVALID` | never | root cannot run until an install, converge or arm puts it right |

The daemon's and GitHub's own codes (`NEWSLETTER_ACTIVE`, `RELEASE_ACTIVE`, `UNARMED`, `INTENT_NOT_CURRENT`,
`HOST_AGENT_UNRESPONSIVE`, `HOST_CONVERGE_STALLED`, `HOST_CONVERGE_IN_PROGRESS`, `PRIVATE_LANE_BUSY`,
`HOST_INTENT_UNSUPPORTED`) and those of the arm, `selftest` and `verify` are in the same table with their side.

Converge's result maps to an answer (`fixtures/converge-results.json`, mode `run`): `converged` and
`already_converged` to their codes; `rolled_back` with `CONVERGE_UNCONFIRMED` to `ROLLED_BACK_UNCONFIRMED`, with
`CONVERGE_INTERRUPTED` to `ROLLED_BACK_INTERRUPTED`, with any other code to `ROLLED_BACK_HEALTH`; `refused` with a
code the table holds to that code (`CONVERGE_HOST_BUSY` to `HOST_BUSY`) and with any other to `CONVERGE_REFUSED`,
except `refused` with `CONVERGE_INTERRUPTED`: a stop that reached converge before it changed anything (once it has,
converge answers `rolled_back`) is step 6's answer for a stop, `TRANSPORT_UNCONFIRMED` with the detail `interrupted`,
retryable and never stored.
When STATE is still there after the forward run, whatever its result line (or with none), the agent runs one
retained-stage `--rollback` in the same run: if it prints `rolled_back` or `converged` and STATE is gone, the answer
is the forward line's own (`CONVERGED`, `ALREADY_CONVERGED`, the `rolled_back` or `refused` mapping above),
`ROLLED_BACK_HEALTH` for `failed` and `ROLLED_BACK_INTERRUPTED` without a result line; otherwise
`CONVERGE_ROLLBACK_INCOMPLETE`. For a forward `converged` or `already_converged` (only its record was left), a
rollback that prints no result line but leaves STATE gone keeps that success; one that prints `failed` does not.
`failed` with STATE gone is `CONVERGE_ROLLBACK_INCOMPLETE` too (nothing is left to roll back with), and no result
line with STATE gone is `ROLLED_BACK_INTERRUPTED` (nothing was left half-done). Converge's code is the `detail`
(`CONVERGE_RESULT_MISSING` without a result line; `interrupted` for `TRANSPORT_UNCONFIRMED`).

### Replay

Answers are stored by `(request_id, audience)`, the last 32, newest last; storing a key again replaces it. A request
whose pair is stored gets that answer again, byte for byte, and nothing runs. The daemon uses a new `request_id` for
every attempt, so only a repeated trigger of the same request replays (`fixtures/replay-cases.json`).

### Budgets

Each T has two budgets (`fixtures/budget-cases.json`): two health rollbacks (`ROLLED_BACK_HEALTH`,
`ROLLED_BACK_INTERRUPTED`) and three unconfirmed ones (`ROLLED_BACK_UNCONFIRMED`). Once either is spent, intents for T
answer `TARGET_EXHAUSTED` until T changes or an arm resets the budgets. A budget is kept while its T's last
`(epoch, sequence)` is not below the floor; root keeps at most 16.

### Retry streak

For each audience, root counts how often in a row the same retryable code answered it (`retry_streak`); another code
or audience starts again at 1. At three, reports show the host blocked on that code.

## Arm

`host-agent arm` is what the `host-arm` Job runs: from the bundle image (`--bundle`) onto the host's filesystem
(`--host-root`), talking to systemd over its private socket (`--systemd`). Its matrix is `fixtures/arm-cases.json`.

- **First arm** (no marker): before any write it checks, in order: Ubuntu 24.04 (`ARM_OS_UNSUPPORTED`); the K3s
  configuration's node name is the bundle's node key (`ARM_NODE_MISMATCH`); the install's completion marker is root's
  0600 schema 1 file (`ARM_COMPLETION_MARKER_INVALID`); `.bootstrap-state.json` under the state root is root's 0600
  schema 1 file (`ARM_BOOTSTRAP_STATE_INVALID`); no STATE (`ARM_CONVERGE_STATE_PRESENT`); the configuration fields the
  host shows (state root, namespace, node key) are the bundle's (`ARM_CONFIG_MISMATCH`; the others are listed as
  `unverified`); each host file the converge may replace is absent where allowed or has a digest the bundle's
  `arm-baseline.json` accepts for its category (`ARM_BASELINE_UNKNOWN`, every unknown file listed); `k3s.service` and
  the K3s configuration are an accepted rendering, the bundle's or its form before the fixed node address
  (`ARM_NODE_ADDRESS_REVIEW_REQUIRED`); an agent already in place is the image's bytes or the agent
  `installed.json` records (`ARM_BASELINE_UNKNOWN`, `agent_binary`); one recorded at a higher `(epoch, sequence)` is
  kept. The bundle's `arm-baseline.json` (`fixtures/arm-baseline.json`; the bundle build renders it) accepts, for every
  category but `agent_binary`, the digests of this bundle's own pins and renderings, the K3s files' forms before the
  fixed node address and the observer profile's superseded releases; a host file from an older build is unknown until a
  reviewed change adds its digest.
- **Armed host** (marker present): no rendering checks; root's records are the baseline. A marker that is not exactly
  the protocol line, or records that do not parse, are `ARM_HOST_STATE_INVALID`; an image whose own bundle fails the
  [bundle rules](#bundle) is `ARM_BUNDLE_INVALID`; a failed write `ARM_WRITE_FAILED`; systemd unreachable
  `ARM_SYSTEMD_UNAVAILABLE`.
- **Trust policy** (both modes, before any write): with a policy installed, the image's must be of its kind and not of
  a lower epoch (`ARM_BUNDLE_INVALID`, `policy_kind` or `policy_epoch`), so no arm turns a production host into one
  that trusts drill tokens, or the reverse; an installed policy that does not read as root's valid policy is
  `ARM_HOST_STATE_INVALID` (`policy`). Neither refusal writes anything.
- **Writes**, in order, each idempotent: `host-converge/` and its three directories; the lock file; the agent and its
  policy (temporary file and rename); the three units; `state/installed.json`; `state/armed.json` (floor as in
  [Order](#order)); on an armed host, `state/agent.json` with budgets reset and these lockouts cleared:
  `CONVERGE_ROLLBACK_INCOMPLETE` (one more retained-stage rollback), `STAGE_MISSING` (the image's bundle staged for one
  rollback, its converge reading snapshot schema 1), `HOST_STATE_INVALID` (state rebuilt, its floor from the converge
  marker: a JSON object whose `epoch` and `sequence` are positive integers, with an optional `source_sha`; a marker
  without them names no floor); with STATE there and no pending run of the agent's to roll it back (a rebuilt state
  included), the image's bundle staged for the recovery's one rollback; then systemd's `Reload`, `EnableUnitFiles` and
  `StartUnit` (`host-converge.path`, and on an armed host with STATE `host-converge-recover.service`);
  `status/arm.json`; and last `status/protocol`.
- It never replaces an agent, policy or unit recorded at a higher `(epoch, sequence)`, never lowers the floor and never
  clears `CONVERGE_K3S_BINARY_REVIEW_REQUIRED`.
- A refused arm writes only `status/arm-refusal.json` (`fixtures/arm-refusal.json`): its code and, for files rendered
  from public templates and pinned binaries only, each refused file's category and SHA-256 (the K3s configuration's
  digest is left empty). Never file content.
- `status/arm.json` (`fixtures/arm.json`) records the mode, the image's `(epoch, sequence)` and source, the floor, the
  lockouts cleared and the configuration fields not verified.

The arm takes the host lock before its checks when the lock file exists (`ARM_HOST_BUSY` while held), and otherwise
right after it created it. On an armed host with STATE it lets the lock go before it starts the recovery, and does not
wait for that job: the recovery takes the lock itself.

The Job needs the host's root filesystem at `--host-root` and the systemd manager's private socket
(`/run/systemd/private`) at `--systemd`. The namespace it compares is the one the kubelet's pod log directories under
the host root name for the platform runtime; it reads those directories' names only, never a log.

## Units

The templates are in [host-agent/units](../../tools/vps-bootstrap/host-agent/units): the path unit
(`PathChanged=` the request, `TriggerLimitIntervalSec=0`), the oneshot service (`StartLimitIntervalSec=0`,
`TimeoutStartSec=1800`, `KillMode=mixed`, `TimeoutStopSec=900`, the fixed `PATH`, and a sandbox) and the boot
recovery oneshot (`ConditionPathExists=` STATE, `After=k3s.service`), which runs under the same sandbox.

- **Sandbox.** `ProtectSystem=strict` with exactly these writable: `/usr/local/bin`, `/var/lib/rancher/k3s` and
  `/etc/rancher/k3s` (K3s's binary, data and configuration), `/etc/systemd/system`, `/usr/local/libexec/personal-cloud`
  (the connector slots, the bridge's helper and the agent), `/etc/apparmor.d` (the observer's profile),
  `/var/lib/personal-cloud` (root's records, STATE and the lock) and `-/sys/kernel/security` (loading the profile; a
  host without it still starts). The daemon's state root stays read-only.
- **One request at a time.** While the agent runs, systemd does not watch the request and does not look again when
  the run ends, so a request renamed in meanwhile starts nothing and gets no status. The daemon sends one request at a
  time and sends again, with a new `request_id`, after a final status or once its own deadline for `received` passed.
  `HOST_BUSY` answers a lock held by something else (the bridge's helper, a converge run by hand).
- **Tunables.** A root-only drop-in may set them (the drill shortens the echo wait), as decimal seconds within
  bounds: `HOST_AGENT_ECHO_TIMEOUT` (step 11's wait, 5 to 300, default 120), `HOST_AGENT_POLL_INTERVAL` (how often the
  agent reads `echo.json`, 0.1 to 10, default 1) and `HOST_AGENT_JWKS_TIMEOUT` (the key set fetch, 1 to 60, default
  20). Any other value is `AGENT_CONFIG_INVALID`, and nothing runs.

## Other subcommands

- **`verify`** (read-only, for CI): `host-agent verify --policy FILE --intent FILE --token FILE --bundle FILE`, one of
  them `-` for standard input. Each file is read byte for byte, and one it cannot open is a usage error. It runs steps
  4, 7, 8 (hashing and reading the tar, writing nothing) and 9 without the order, and prints one JSON line with the
  code (`VERIFIED` or the refusal), the detail, the audience, T, the epoch and the sequence. Exit 0 verified, 1
  refused, 2 usage, 3 retryable.
- **`selftest`** (the gate converge runs on a new agent before it installs it): `host-agent selftest --policy FILE`
  checks the binary's protocol, the policy and the host-converge directories, prints one JSON line and exits 0 only
  for `SELFTEST_OK`.

## Assumptions

The contract's guarantees rest on these:

- The token is treated as a signed statement, not a bearer credential: what it can cause is bounded by its audience
  (one intent), the installed policy and the order rules.
- Only the `intent` job of `vps-host.yml` on `main` in `production` matches the production policy; the workflow's
  shape is held by its own tests.
- The host's clock is within the policy's `iat` allowance of GitHub's.
- `status/`, `arm.json` and `arm-refusal.json` are hints for reports: root never reads them back. Its decisions use
  `state/` and the request files, each checked as [Requests](#requests) and [Token](#token) describe.

## Fixtures

`fixtures/` holds: the marker (`protocol`); an intent (`intent.json`) and the decoder's cases with their audiences
(`intent-cases.json`); a request (`request.json`) and an echo (`echo.json`); the file-reading cases
(`request-file-cases.json`); the trust policies (`policy-production-test.json`, `policy-drill-test.json`) and refused
ones (`policy-cases.json`); a **test-only** RSA key (`test-only-signing-key.json`, a JWK that no policy of any host
trusts: GitHub's key set never holds it) and its key set (`test-only-jwks.json`) with key-set cases (`jwks-cases.json`);
the token cases (`token-cases.json`: header and payload bytes, the token they sign to with the test key, the clock and
the answer); the tar cases (`tar-cases.json`); T (`target-cases.json`); order, replay and budget cases
(`floor-cases.json`, `replay-cases.json`, `budget-cases.json`); the code table (`codes.json`); converge results
(`converge-results.json`); statuses (`status-*.json`) and the status, arm and refusal schemas (`*.schema.json`); the
arm's files (`armed.json`, `installed.json`, `arm.json`, `arm-refusal.json`, `arm-baseline.json`), the bundle's
`sequence.json`, and the arm matrix (`arm-cases.json`). Every digest, repository and identity in them is synthetic.

Changing a field, a code or a rule is a new `host-converge-v2` beside this one.
