# Clean-host drill

A fresh Ubuntu 24.04 GitHub runner stands in for a new VPS. The [Clean VPS drill](../../../.github/workflows/vps-drill.yml)
workflow builds this commit's image of every VPS service and the [bootstrap bundle](../README.md), then runs the bundle's
own installer on the runner, as on a new server. A branch that changes the install path or a VPS service must pass it
before it merges: CI calls it and its gate requires it ([CI/CD](../../../docs/ci-cd.md#the-clean-vps-drill)). A branch that
only merged `main`'s changes to that path skips it, since `main`'s own run checks them. On `main` it runs when that path
changes, weekly, and on demand; Home reports a failed run there.

[verdict.py](verdict.py) says what a run means. A check that failed refuses the commit. A run that broke off, because of
the machine, a download or the install, has judged nothing, and CI tries it once more on fresh machines.
After installation, a failed restore or router check rejects the commit. An upgrade assertion also rejects it.
An image pull or a command that times out before the upgrade can be checked still leaves the result undecided.

## Isolated application recovery

The private repository's manual Bazel drill uses [local_cluster.py](local_cluster.py) on a separate
Docker network per case. It enables the pinned node's local storage provisioner, renders checked
manifests with the embedded kubectl and feeds synthetic artifacts to the two Flux controllers.
It covers a populated backup, first use with no backup and interrupted transfers. The node has no host
mounts or published ports. The private runbook lists the prerequisites, substitutions and evidence.
The installation workflow below keeps its own scope and does not fetch private artifacts.

## What it proves

1. The installer completes on a clean host: K3s, firewall chain, fixed node address, AppArmor profile, foundation,
   Secrets, the state restore Job, the runtime rollout (every Deployment ready), the in-cluster and DNS checks, and
   Flux's controllers and releases.
2. The restore Job takes the newest complete backup, skipping an older complete one and a newer one without its
   manifest, and the restored Newsletter database holds exactly the expected rows (count and digest). Newsletter then
   opens that file (its own tables appear beside the drill table).
3. A backup Job made from the `platform-backup` CronJob writes one new complete backup whose drill rows match.
4. The platform namespace's [workload admission policy](../../../platform/k3s/admission/README.md), which the install
   applied with the foundation and bound with Deny, holds on a real node ([admission_drill.py](admission_drill.py)): it
   compiled without type warnings and the node supports `supplementalGroupsPolicy`; every Deployment with replicas is
   ready; a Pod from every workload template of the bundle and of this commit's service kustomizations (those of the
   services the drill bundle leaves out included) is admitted in a server dry run; one Job from each CronJob but
   `platform-backup` (its Job already ran) starts its Pod and is deleted; and every crafted case of
   [admission_cases.py](../../../platform/checks/admission_cases.py) gets the answer it names, a root Pod, a root init
   container, a root CronJob template, a missing `runAsGroup`, a privileged container, an unconfined AppArmor profile, a
   system-bus mount without the observer's profile, a writable host path, an unlisted host port and a probe naming a
   host among the refused, each by its code. A root ephemeral container is refused on a Pod that never runs. Nothing a
   case describes is created, and no Pod of the services tunnel (scaled to none) runs: its template gets the server dry
   run only. Last, this commit's policy with one allowlist changed applies over the installed one as a release delivers
   it (server-side, under the release identity's field manager, with no forced conflicts) in a server dry run: the
   install created the policy and its binding under that manager.
5. Flux ([flux_drill.py](flux_drill.py)): both controllers run, every release's `Kustomization` exists, and each
   release's manifests of this commit are accepted in a server dry run as the ServiceAccount Flux applies them with, in
   place of the installer's fields as its takeover does, so a kind its Role lacks or a Pod a policy refuses fails here.
   The drill's bundle suspends the releases: what they would fetch is production's.
6. Every service the bundle leaves out, one after the other ([services_drill.py](services_drill.py)): applied from its
   generated manifest with this commit's image, it becomes ready, so its program runs with the variables Kubernetes
   sets, the volumes and the Secrets of a real cluster; a Job from each of its CronJobs succeeds; and its Pod is gone
   within a minute of being told to stop. A program that ends at its start fails the drill as
   `SERVICE_ENDS_AT_ITS_START`. The services are the directories of `platform/k3s` with a `release.properties`, so a new
   one is in from its first commit.
7. A second install changes nothing (`already_initialized`).

<a id="k3s-upgrade"></a>

## K3s upgrade

The workflow's second job runs [k3s_upgrade.py](k3s_upgrade.py) on a machine of its own. It installs an earlier K3s
(`FROM`, at most one minor behind the pin) with the VPS's unit, configuration, firewall and node address, and then:

1. as the ServiceAccount Flux applies the upgrade with, only Jobs in the upgrade's namespace can be written, and the
   namespace's policy refuses every crafted Job that is not K3s's own upgrade image running its own `upgrade`;
2. this commit's [upgrade Job](../../../platform/flux/README.md#k3s) finishes, with the node, the binary and one restart
   of K3s on the version [versions.json](../../../platform/versions.json) pins, and an application's container kept running
   (K3s's own CoreDNS may be replaced, when the new version brings another one);
3. the same Job once more finishes and changes nothing.

Move `FROM` when the pin's minor moves.

## Stand-ins

Everything is synthetic and nothing reaches production:

- [prepare_drill.py](prepare_drill.py) writes random credentials (every outbound address is a reserved `.invalid`
  name but the Router's, below), the synthetic backups in Storage's layout (written by the backup job's own exporter)
  and the image references.
- [registry.py](registry.py) serves Bazel's OCI layouts by digest on 127.0.0.1; K3s reaches it as a mirror of the
  images' registry, so the bundle keeps its real `@sha256` references. Nothing is pushed.
- [fake_storage.py](fake_storage.py) answers the backup job's and the restore's Storage routes over a local directory,
  with the key derived from the synthetic Fleet key, over HTTPS on the node address's port 443 (the backup code takes
  an https origin without a port) with a certificate from the run's CA. It listens on port 9443, and two NAT rules hand
  it the node address's 443, because some hosted runners have a program of their own on that port.
- [fake_router.py](fake_router.py) answers the one Router call Newsletter makes before it starts (its startup check
  lists the Router's models and needs the ones its settings name), over HTTPS on the node address with a certificate
  from a CA made for the run. No model runs; Todofy's `.invalid` address only degrades that startup check, as an outage
  would.
- [newsletter_settings.py](newsletter_settings.py) installs this commit's `newsletter/content-config` in the empty
  settings volume, from one more init container in the pod that otherwise reads the published settings from GitHub's
  public API. That API's hourly limit belongs to an address, and a hosted runner shares its address.

The drill's copy of the bundle differs in `runtime.json`, `foundation.json` and `flux-releases.json` only: the releases
and every CronJob are suspended (nothing backs up or reports on a schedule), the observer's report URL is a reserved
`.invalid` name instead of the Fleet host (the admission phase starts one observer Job, whose report reaches nothing),
the backup pod's Storage origin is the fake on the node address, the services tunnel is scaled to none, Newsletter
asks the addresses of its synthetic settings, Newsletter's and the backup pod trust the run's CA file (`SSL_CERT_FILE`,
from a ConfigMap the foundation adds, mounted read-only) instead of the public roots, and Newsletter's settings come
from `ConfigMap/settings-newsletter` populated in `foundation.json` from this commit's `newsletter/content-config/`. Every pod keeps the settings the admission policy requires: no
host network and no host directory beyond the policy's list.
Restore and backup use the same pod spec, as in production.

## Not covered

The tunnel and its public routes (its Deployment is scaled to none), the real Storage and Dropbox, Fleet reports,
a release Flux fetches and verifies, the owner's private inputs and a migration from an old host (`old_paths`).
[rebuild](../../../docs/rebuild.md) lists the remaining manual steps.

The separate [rebuild drill](../../rebuild-drill/README.md) runs the platform backup and restore against the
Storage Worker with synthetic data and a local Dropbox substitute.

## Run it

Only on a disposable machine: the installer changes the host as on a new VPS (and stops Docker). The workflow's steps
are the procedure; [clean_host.py](clean_host.py) prints its phases (each with its seconds) and one final JSON line
whose `phases` sums them up, and after a failure the cluster's state and logs (all synthetic). A failed run's line
carries a fixed code: a check's own, or for an error no check names `DRILL_<STEP>_FAILED` with the error's type and innermost
frames (never its message), the step being the part of the run it broke (`STEPS` in clean_host.py: inputs, certificates, bundle,
host, stand_ins, install and on through the phases). It exits with 3 when a check refused the commit and with 1 when the
run broke off or the install failed. The job's limit is 90 minutes. The offline parts are checked by `bazel test //tools/vps-bootstrap/drill:check`.

## Isolated controller checks

The private suite uses `//tools/vps-bootstrap/drill:local_cluster` for its admission and recovery checks.
It starts the pinned K3s node with an embedded container runtime and both pinned Flux controllers on an
internal Docker network. It streams test images to that node and serves synthetic artifacts with the
read-only registry above. The nested kubelet needs a privileged Docker container on the disposable runner.
No host directory, host port, production credentials or external cluster are needed. The caller owns only
its randomly named test containers and network and removes them on exit.
