# Workload admission policy

This directory hardens the platform namespace: a `ValidatingAdmissionPolicy` and its binding hold every Pod the
namespace runs, and every Pod template of a workload there, to one least-privilege baseline. The API server refuses a
request that misses it (`validationActions: [Deny]`), and refuses too when the policy cannot be evaluated
(`failurePolicy: Fail`). The binding selects the namespace by its `kubernetes.io/metadata.name` label; the installer
writes the configured namespace there, as it does for the rest of the foundation.

| Matched | Operations |
| --- | --- |
| Pods, and their `ephemeralcontainers` subresource | create, update |
| Deployments, ReplicaSets, StatefulSets, DaemonSets, Jobs, CronJobs (their Pod template) | create, update |

An update is judged only when it writes the Pod's spec or the workload's Pod template: scaling, labels, finalizers and
status bookkeeping pass unjudged.

## The baseline

Each validation's message starts with its code; the API server names the first one a request misses. Container rules
cover init and ephemeral containers too.

| Code | Requirement |
| --- | --- |
| `ADMISSION_RUN_AS_NON_ROOT` | every container's effective `runAsNonRoot` is true |
| `ADMISSION_RUN_AS_USER` | every container's effective `runAsUser` is set and not 0 |
| `ADMISSION_RUN_AS_GROUP` | every container's effective `runAsGroup` is set and not 0 |
| `ADMISSION_FS_GROUP` | `fsGroup`, when set, is not 0 |
| `ADMISSION_SUPPLEMENTAL_GROUPS` | `supplementalGroups` holds no 0 |
| `ADMISSION_SUPPLEMENTAL_GROUPS_POLICY` | `supplementalGroupsPolicy: Strict` (the image's own group file adds nothing) |
| `ADMISSION_PRIVILEGED` | no container is privileged |
| `ADMISSION_PRIVILEGE_ESCALATION` | every container sets `allowPrivilegeEscalation: false` |
| `ADMISSION_CAPABILITIES` | every container drops `ALL` and adds none |
| `ADMISSION_PROC_MOUNT` | `procMount` is `Default` |
| `ADMISSION_SECCOMP` | every container's effective seccomp profile is `RuntimeDefault` or `Localhost` |
| `ADMISSION_APPARMOR` | every AppArmor field and legacy AppArmor annotation is the runtime's default or a listed Localhost profile (the `appArmorProfiles` variable); never unconfined |
| `ADMISSION_HOST_NAMESPACES` | no `hostNetwork`, `hostPID` or `hostIPC` |
| `ADMISSION_SYSCTLS` | no sysctls |
| `ADMISSION_SERVICE_ACCOUNT` | `default`, `platform-controller` or `platform-observer` |
| `ADMISSION_VOLUME_TYPES` | persistent volume claims, `emptyDir`, `configMap`, `projected` and `hostPath` volumes only |
| `ADMISSION_CLAIMS` | only the platform's own claims (the `claims` variable) |
| `ADMISSION_HOST_PATHS` | only the listed host paths, each with its listed type (the `hostPaths` variable) |
| `ADMISSION_HOST_PATH_MOUNTS` | host paths mounted whole (no `subPath` or `subPathExpr`), read-only when their entry (path and type) says so, and the system bus only by a container with the observer's AppArmor profile and a non-root uid |
| `ADMISSION_HOST_PORTS` | host ports only those listed (`hostPorts`), each on `127.0.0.1` |

The allowlists hold what the platform's workloads use today and nothing more; a test fails when one holds an unused
entry. A change that needs a new allowance relaxes the policy in the same change or before it; one that drops a use
tightens it only after that change is on `main` (the history check below).

## Checks

- [platform/checks/admission.py](../../checks/admission.py) mirrors the policy in Python, rule by rule in its order,
  and reads the allowlists from the policy itself. [platform/tests/admission_policy](../../tests/admission_policy)
  holds it to: every platform-namespace workload of this commit, the install's restore Job and the repair Job are
  admitted, and each crafted case of [admission_cases.py](../../checks/admission_cases.py) is refused first by its
  code.
- `bazel run //platform/checks:admission_history -- <base>` checks this commit's policy against the workloads of the
  commit a release replaces (CI's Changes job; [CI/CD](../../../docs/ci-cd.md)).
- The [clean-host drill](../../../tools/vps-bootstrap/drill/README.md) installs the policy with Deny on a real node,
  in its own workflow outside the CI gate, and is the only check of the real CEL: every Deployment of the drill bundle
  with replicas becomes ready; a Pod from every workload template (Codex gateway and KV store, which the bundle leaves
  out, included) is admitted in a server dry run; one Job from each CronJob of the bundle but `platform-backup` (whose
  Job an earlier phase ran) starts its Pod; and every crafted case gets the answer the mirror gives. Codex gateway,
  KV store, the services tunnel (scaled to none) and the KV store CronJobs are judged by dry run only: no Pod of
  theirs runs in the drill.

## Delivery

A fresh install applies the policy with the [foundation](../bootstrap/README.md), right after the namespace and its
identities and before the restore Job. Delivery to an installed host comes with later changes, through the release
path's own identity and the host converge.

Until then nothing updates the policy on a host after its install: a host installed in that window keeps the policy
of the commit it was installed from. A change that relaxes the policy (a new host file, port, claim or profile)
therefore either lands after delivery exists, or carries an owner step that applies the new bundle's policy and
binding (both in its `foundation.json`, rendered for the host's namespace) to such a host before the release that needs
them ([rebuild](../../../docs/rebuild.md), step 5). Without it the API server refuses that release's new Pod
templates.
