# Clean-host drill

A fresh Ubuntu 24.04 GitHub runner stands in for a new VPS. The [Clean VPS drill](../../../.github/workflows/vps-drill.yml)
workflow builds this commit's Newsletter and Platform images and the [bootstrap bundle](../README.md) for them, then runs
the bundle's own installer on the runner, as on a new server. It runs when the install path changes (platform,
Newsletter, the bundle, its installer or release tools), weekly, and on demand; Home reports a failed run on `main`.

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
   mount and an unlisted host port among the refused, each by its code. A root ephemeral container is refused on a
   Pod that never runs. Nothing a case describes is created. No Pod of Codex gateway, KV store (Deployment and
   CronJobs) or the services tunnel (scaled to none) runs: their templates get the server dry run only.
5. A second install changes nothing (`already_initialized`).
6. The owner [converge](../README.md#converge) from a host installed before the A/B slots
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
7. The host connector's A/B slots: slot `a` and the upgrade `.path` run and no single `cloudflared-platform.service` is
   left; a good upgrade switches to slot `b`, and a failing one rolls back and leaves `b` active.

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
- The connector unit runs a placeholder (a synthetic token opens no tunnel), and the converge's slot `a` a mock that
  answers the slot health check.

The drill's copy of the bundle differs in `runtime.json` and `foundation.json` only: every CronJob is suspended
(nothing backs up or reports on a schedule), the observer's report URL is a reserved `.invalid` name instead of the
Fleet host (the admission phase starts one observer Job, whose report reaches nothing), the backup pod's Storage origin
is the fake on the node address, and Newsletter's and the backup pod trust the run's CA file (`SSL_CERT_FILE`, from a
ConfigMap the foundation adds, mounted read-only) instead of the public roots. Every pod keeps the settings the
admission policy requires: no host network and no host directory beyond the policy's list. Restore and backup use the
same pod spec, as in production.

## Not covered

The tunnel and its public routes, the real Storage and Dropbox, Fleet reports, the release daemon's releases, the
owner's private inputs and a migration from an old host (`old_paths`). [rebuild](../../../docs/rebuild.md) lists the
remaining manual steps.

## Run it

Only on a disposable machine: the installer changes the host as on a new VPS (and stops Docker). The workflow's steps
are the procedure; [clean_host.py](clean_host.py) prints its phases (each with its seconds) and one final JSON line
whose `phases` sums them up, and after a failure the cluster's state and logs (all synthetic). The job's limit is 90
minutes. The offline parts are checked by `bazel test //tools/vps-bootstrap/drill:check`.
