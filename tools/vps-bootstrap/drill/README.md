# Clean-host drill

A fresh Ubuntu 24.04 GitHub runner stands in for a new VPS. The [Clean VPS drill](../../../.github/workflows/vps-drill.yml)
workflow builds this commit's Newsletter and Platform images and the [bootstrap bundle](../README.md) for them, then runs
the bundle's own installer on the runner, as on a new server. It runs when the install path changes (platform,
Newsletter, the bundle, its installer or release tools), weekly, and on demand; Home reports a failed run on `main`.
A branch that only merged `main`'s changes to that path skips it, since `main`'s own run checks them.

## What it proves

1. The installer completes on a clean host: K3s, firewall chain, fixed node address, AppArmor profile, foundation,
   Secrets, the state restore Job, the held runtime rollout (every Deployment ready), the in-cluster and DNS checks,
   and the connector unit.
2. The restore Job takes the newest complete backup, skipping an older complete one and a newer one without its
   manifest, and the restored Newsletter database holds exactly the expected rows (count and digest). Newsletter then
   opens that file (its own tables appear beside the drill table).
3. A backup Job made from the `platform-backup` CronJob writes one new complete backup whose drill rows match.
4. The platform namespace's [workload admission policy](../../../platform/k3s/admission/README.md), which the install
   applied with the foundation and bound with Deny, holds on a real node ([admission_drill.py](admission_drill.py)):
   it compiled without type warnings and the node supports `supplementalGroupsPolicy`; every Deployment with replicas
   is ready; a Pod from every workload template of the bundle and of this commit's platform kustomization (Codex
   gateway and KV store included, which the drill bundle leaves out) is admitted in a server dry run; one Job from
   each CronJob but `platform-backup` (its Job already ran) starts its Pod and is deleted; the bundle's repair Job is
   admitted; and every crafted case of [admission_cases.py](../../../platform/checks/admission_cases.py) gets the
   answer it names, a root Pod, a root init container, a root CronJob template, a missing `runAsGroup`, a privileged
   container, an unconfined AppArmor profile, a system-bus mount without the observer's profile, a writable libexec
   mount, an unlisted host port and a probe naming a host among the refused, each by its code. A root ephemeral
   container is refused on a Pod that never runs. Nothing a case describes is created. No Pod of Codex gateway, KV
   store (Deployment and CronJobs) or the services tunnel (scaled to none) runs: their templates get the server dry
   run only. Last, this commit's policy with one allowlist changed applies over the installed one as a release
   delivers it (server-side, under the release identity's field manager, with no forced conflicts) in a server dry
   run: the install created the policy and its binding under that manager.
5. A second install changes nothing (`already_initialized`). The release daemon's side of the host converge then
   starts from a host no converge has reached ([daemon_host.py](daemon_host.py)): its pod started first, so the
   host-converge directory is only the parent kubelet created for its mount (root's, 0755, empty), and the daemon,
   reached on its loopback host port with the release credential, keeps `host` out of its default node status,
   refuses the host view without that credential, answers it `armed: false` with nothing else, stores a synthetic
   intent and refuses a start `UNARMED`, writing nothing. The converge below takes that parent as its own.
6. The host [converge](../README.md#converge) from a host installed before the A/B slots
   ([pre_ab_host.py](pre_ab_host.py)): the installed host is reshaped to run the single `cloudflared-platform.service`
   with no slots, and slot `a` runs a mock connector (a drill drop-in with the slot template drop-in's file name, so it
   sets `Type=simple` itself). Three mocks fail the converge at different points: one never reports ready (slot `a`'s
   first health check, the single unit still running), one stops reporting ready once the `active-slot` marker names
   `a` (the check of the slot alone, after the single unit was stopped and disabled), and one crashes once the single
   unit's file is gone (a non-zero exit: systemd holds the slot `activating` to restart it for longer than the check
   that the connector converged waits for it, so that check refuses). Each run answers `rolled_back`, its progress lines show it failed there, and every
   file (mode, owner, group and content; links by target, the units' `multi-user.target.wants` links among them) and
   connector unit state it may change is as before. One more run with the second mock is killed (SIGKILL, no rollback
   of its own) while it waits alone, and fails the drill if its first health check does not pass in time: the next run
   refuses, and `converge.py --rollback` answers `rolled_back` with the host as before. With a
   healthy mock it answers `converged` (slot `a` and the upgrade `.path` run, the single unit is gone). K3s then
   restarts once: `converge.k3s_run`, run from the bundle as converge.py runs it, must name K3s's systemd invocation
   (`active`), the same after a `daemon-reload` and a new one after the restart, which is what the rollback's K3s
   restart decision rests on. A second run then answers `already_converged` and changes nothing. K3s and the connector
   already run the bundle's pins here, so the drill moves the layout only; the unit tests cover replacing them and
   K3s's rollback.
   The converged host also carries the [upgrade bridge](../README.md#connector-upgrade-bridge): the bundle's helper
   binary and the protocol marker. Every run also installs the [host agent](../README.md#host-converge-agent)'s files
   (the agent, its trust policy, its three units, `installed.json` and its directories), and each failing run takes
   them back with the rest; no run enables one of its units.
7. Root's [host agent](../README.md#host-converge-agent) ([host_agent_drill.py](host_agent_drill.py),
   [contract](../../../contracts/host-converge-v1/README.md)), right after that converge and before the bridge's case
   (its builds rise above the bundle's pin, which any later converge refuses). The agent's files are the bundle's,
   with their owners and modes, and nothing is enabled or armed. A root-only drill drop-in shortens the agent's echo
   wait (`HOST_AGENT_ECHO_TIMEOUT=30`, read every 0.2 s) and its unit's run time, and the installed agent arms the host
   from the drill's bundle (`host-agent arm`, a first arm over systemd's private socket): `arm.json`, the protocol
   marker, and the `.path` watch enabled and running. The drill then writes the release daemon's requests as its user
   (a temporary file, then one rename into the request directory), each carrying an OIDC token this job minted for
   that request's intent, which only the drill trust policy rendered for this repository, branch and event accepts:
   - a bundle one sequence later whose recover unit is one comment line longer is answered `CONVERGED` only after the
     drill echoed root's nonce before the change (`echoing`) and after it (`confirming`, converge's `--echo-fd`); the
     converge, run by the agent under its unit's sandbox, installed the new unit and recorded the new point in
     `installed.json` and its marker;
   - the same request again gets the same status, byte for byte, and nothing runs;
   - the bundle at the arm's sequence is refused below the floor (`BUNDLE_ROLLBACK`, `below_floor`);
   - while the drill holds the shared host lock, a request is answered `HOST_BUSY` (refused, naming no request);
   - with the lock free, the same intent under a new request ID is `ALREADY_CONVERGED` after one echo.

   The last four change none of the files the converge installs or records. The tokens come from a workflow step with
   the job's `id-token: write`: one per intent, its audience naming that intent's bytes, masked in the log and read
   only by root.

   The release daemon then reads the armed host through its read-only mount of the parent, though the children came
   after its pod started (`armed: true`, root's last status), refuses a start of its synthetic intent by its releases
   (no release of those images runs here) without touching the request directory, and its pod restarts on the laid
   directories: kubelet changes none of their owners or modes, and the new process answers `armed: true` again.
8. The [upgrade bridge](../README.md#connector-upgrade-bridge) ([connector_bridge.py](connector_bridge.py)), with
   root's real helper started by its own `.path` watch and the drill writing the release daemon's requests as its
   user. The host is the bridge's (the marker, root's history naming the pin, each directory's owner and mode). A good
   build switches to slot `b` only once the drill echoes root's nonce; a good build left unconfirmed goes back to `b`
   with slot `a`'s earlier binary restored and no attempt counted; a build failing the health gate goes back three
   times, each counted, and its fourth request is refused (`ATTEMPTS_EXHAUSTED`) while a newer build switches to `a`
   and slot `b` keeps the last good one. A downgrade, a conflicting digest, a repeated request (the same answer, nothing
   run) and a request for the running build change nothing, and a request file root owns, a symlink, a FIFO, a hard
   link and an oversized file are refused unread. While the drill holds the shared host lock (as a converge, the
   install or recovery holds it), and again while converge's working directory is there, a request is answered
   `HOST_BUSY` (refused, naming no request, the helper's unit ending in `success`) with root's history, the run state
   and both slots as they were; written again once the host is free, it gets its own answer. The bundle's converge,
   run while the drill holds the lock, is refused (`CONVERGE_HOST_BUSY`); with the lock free, root's history now names
   builds above the bundle's pin, so it refuses again (`CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED`); each time every
   path and unit state it may change is as before. The phase's summary line names all three (`host_busy`,
   `converge_busy`, `converge_older_pin`). Every version is above
   the bundle's pin, from a local origin (the helper's drill-only `CONNECTOR_UPGRADE_SOURCE_ORIGIN`, loopback only),
   with short waits in a drill drop-in. The unit keeps its real start limit: each case starts from a fresh count (`systemctl reset-failed`), and the last
   one runs into it on purpose: the limit's starts answer, the next is refused (`start-limit-hit`) and fails the
   `.path` watch, and `reset-failed` with a start of the watch brings the helper back.

## Stand-ins

Everything is synthetic and nothing reaches production:

- [prepare_drill.py](prepare_drill.py) writes random credentials (every outbound address is a reserved `.invalid`
  name but the Router's, below), the synthetic backups in Storage's layout (written by the backup job's own exporter)
  and the image references.
- [registry.py](registry.py) serves Bazel's OCI layouts by digest on 127.0.0.1; K3s reaches it as a mirror of the
  images' registry, so the bundle keeps its real `@sha256` references. Nothing is pushed.
- [fake_storage.py](fake_storage.py) answers the backup job's and the restore's Storage routes over a local directory,
  with the key derived from the synthetic Fleet key, over HTTPS on the node address's port 443 (the backup code takes
  an https origin without a port) with a certificate from the run's CA.
- [fake_router.py](fake_router.py) answers the one Router call Newsletter makes before it starts (its startup check
  lists the Router's models and needs both of its own), over HTTPS on the node address with a certificate from a CA
  made for the run. No model runs; Todofy's `.invalid` address only degrades that startup check, as an outage would.
- The connector unit runs a placeholder (a synthetic token opens no tunnel), the converge's slot `a` a mock that
  answers the slot health check, and the upgrade bridge's builds are mocks from a local origin; the drill stands in
  for the release daemon, which runs no release here.
- [agent_inputs.py](agent_inputs.py) runs before the root step without root: it swaps the bundle's production trust
  policy for a drill policy of this repository, branch and event (no production policy is ever installed on the
  runner), and writes the two bundle tars the host agent phase sends and their canonical intents with
  [bundle_tar.py](../host-bundle/bundle_tar.py), which CI's publish and sign steps on main share. The bundle's
  sequence is the workflow's constant 100 (any positive point does on a new host); a build without the define carries
  the sentinel 0, which the drill refuses (`DRILL_BUNDLE_UNSEQUENCED`) as the agent does. When this repository is the
  one the bundle's production policy names, its numeric ID must be that policy's, so every drill run checks the
  committed policy's ID. The tokens are real GitHub OIDC tokens; the agent checks them
  against GitHub's published keys.

Beside the drill trust policy, the drill's copy of the bundle differs in `runtime.json` and `foundation.json` only:
every CronJob is suspended (nothing backs up or reports on a schedule), the observer's report URL is a reserved
`.invalid` name instead of the Fleet host (the admission phase starts one observer Job, whose report reaches nothing),
the backup pod's Storage origin is the fake on the node address, and Newsletter's and the backup pod trust the run's CA
file (`SSL_CERT_FILE`, from a ConfigMap the foundation adds, mounted read-only) instead of the public roots. Every pod
keeps the settings the admission policy requires: no host network and no host directory beyond the policy's list.
Restore and backup use the same pod spec, as in production.

## Not covered

The tunnel and its public routes, the real Storage and Dropbox, Fleet reports, the release daemon's releases and an
accepted host converge attempt (its drain, bundle fetch, request and echoes: the drill writes the agent's requests and
echoes itself, and the daemon only answers its refusals and host view), the production trust policy on a host, the
`intent` job that signs production intents, the owner's private inputs and a migration from an old host
(`old_paths`). [rebuild](../../../docs/rebuild.md) lists the
remaining manual steps.

## Run it

Only on a disposable machine: the installer changes the host as on a new VPS (and stops Docker). The workflow's steps
are the procedure; [clean_host.py](clean_host.py) prints its phases (each with its seconds) and one final JSON line
whose `phases` sums them up, and after a failure the cluster's state and logs (all synthetic). A failed run's line
carries a fixed code: a check's own, or for an error no check names `DRILL_<STEP>_FAILED` with the error's type and innermost
frames (never its message), the step being the part of the run it broke (`STEPS` in clean_host.py: inputs, certificates, bundle,
host, stand_ins, install and on through the phases). The job's limit is 90 minutes. The offline parts are checked by `bazel test //tools/vps-bootstrap/drill:check`.
