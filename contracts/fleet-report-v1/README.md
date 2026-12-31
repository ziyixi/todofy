# Fleet report v1

One fixed host sends content-free observations to `POST /api/internal/fleet/v1/receipt`.
The application authenticates an independent machine identity by HMAC-SHA256 of the **exact UTF-8 request bytes**,
using `X-Fleet-Key-Id: primary` and `X-Fleet-Signature: <64 lowercase hex>`.
The path alone is exempt from owner Access; the signature is mandatory even for a logged-in owner.

The authoritative IDL is `proto/fleet/telemetry/v1/host_report.proto`; its generated JSON Schema and the synthetic
fixture are consumer artifacts. Raw reports are limited to 64 KiB. No logs, private hostnames/IP addresses,
configuration/environment, mail, tasks, prompts or provider responses may be sent.

`host_key` is the configured public alias and `epoch` is an explicitly configured generation. A new host/credential
must use a new epoch; the monitor never guesses a reset. `sequence` is durably reserved before transmission.
Retry reuses identical bytes, UUID and signature. Identical latest sequence/hash returns
`{"version":"fleet-receipt-v1","accepted":false,"sequence":N}` without refreshing server receipt time;
an older or conflicting sequence is 409. Successful new persistence returns the same envelope with `accepted:true`.

Reports observed more than ten minutes ago or more than two minutes in the future fail. Freshness uses the server's
receipt time: fresh ≤10 minutes, stale ≤20 minutes, otherwise missing. Never-seen is unknown. A lost report is not
a diagnosis of the host. Optional fields remain unknown rather than guessed as zero or healthy.

`runtime` embeds the shared `platform.runtime.v1.NodeStatus` directly. The local RuntimeService endpoint is
`GET /api/v1/nodeStatus`; observations older than sixty seconds are not forwarded as current evidence.
The observer verifies node/workload aliases and unique, sorted configured workload keys. Desired release metadata
and actual physical image/provenance remain distinct; an absent actual identity cannot prove deployment success.
`observer_source_sha` is the observer image's baked build identity,
or null when unavailable; it does not come from an environment variable or the requested release.

Exactly the k3s/cloudflared/ssh aliases are required; `configured_daemons` names the ones the host has. Kubernetes state, readiness, daemon state and Newsletter process/drain state are distinct. None proves
Codex or email success. `unknown_count` means provider outcomes need reconciliation, not a retry permission.
Optional `newsletter.daily_run` is the newest run the schedule started: its `issue_date` and `state`, the `reason` a
blocked or failed one ended with, and the error most of its failed steps ended with (`step_error`, `failed_steps` counts
them all). They are the engine's fixed codes, never exception text; an engine without the route leaves the object out.

Optional `workload_inventory` reports Kubernetes readiness for Deployments and CronJobs, and the arrival of what Flux
delivers, for those that declare a public monitoring alias. It is independent of `runtime.workloads`: discovering a ready workload supplies no release identity, daemon ACK or
business result and changes no release calculation. The report's `observation_time` applies to this inventory.
`state` is `observed` after a complete discovery, `unavailable` when it could not be read, or `truncated` when the bounded
discovery is incomplete (more rows than the limit, or CronJobs or Flux objects that could not be listed). A missing inventory from an
older observer remains unknown. An empty `observed` inventory means no declared workload was found; `unavailable` and
`truncated` never establish that an absent workload is healthy.

Deployments are the rows of `workloads` (at most 16); CronJobs and Flux deliveries are the rows of `jobs` (at
most 32; absent from older observers, which read Deployments only). Each row has a public `workload_key`, unique across both lists,
sorted in ascending order within its list and matching the existing 32-character safe alias format. Rows carry `ready`,
`starting`, `stopped`, `degraded` or `unknown`, optional nonnegative 32-bit desired/ready/restart counts, and a required
`readiness_probe` boolean. Missing counts remain unknown. `readiness_probe:false` means no readiness probe was declared;
a ready Pod without a probe does not prove endpoint health. Optional `app` is the app.toml id in the workload's
`app.kubernetes.io/part-of` label (absent when unlabelled).
A CronJob row has no replica counts. It carries `suspended`, `active_count` and, once they exist, `last_schedule_time`
and `last_success_time`; its state is `starting` while a run is active, `degraded` when the last scheduled run is newer
than the last success (the run failed), `stopped` when suspended otherwise, and `ready` after a success or before the
first run. Optional `image_pull_failed` is `true` on a row (either list) while a current Pod of that workload has a
container waiting on its image (`ErrImagePull` or `ImagePullBackOff`), and absent otherwise; the waiting reason itself is
not sent. A `degraded` CronJob row may carry why its last run ended, read from the workload's newest failed Pod:
`last_failure` is `oom_killed` (the container hit its memory limit), `deadline_exceeded` (the Pod outlived its
deadline), `evicted` or `error` (any other non-zero exit), and `last_exit_code` (0–255) its container's exit code. Both
are absent when no failed Pod is left (a Job past its deadline deletes its Pods), on other rows and from older
observers; no log line is sent.

Optional `job` is the record of the declared job that a CronJob looks at (`common.jobs.v1.Job`,
[docs/jobs.md](../../docs/jobs.md)): the job writes it to its container's termination message, and the observer passes on
the newest one it can read; any other message of a container stays where it is. A report over the limit drops these records first.

A delivery is a Flux Kustomization, and its runs are the versions it was given: `last_schedule_time` is when Flux first
tried the newest one, `last_success_time` when it first applied the newest one that arrived, `active_count` is 0. Its
state is `ready` once the newest version is applied, `starting` while one is on its way, `stopped` when suspended, and
`degraded` when two reports in a row saw it refused: its source could not be read or verified, it could not be applied,
or what it applied did not get ready. The workloads then go on with the version from before. Namespace, object and Pod names, schedules, URLs, probe bodies
and response content are never transmitted.

Fleet alerts from the inventory by state alone, with no list of apps: `workload_unready` when a Deployment row is
`starting` or `degraded` (Home sees it after ten minutes, so a rollout passes quietly), `workload_job_failed` when a
CronJob row is `degraded` (each failed job named by a `job_<alias>` metric, `job_<alias>_<last_failure>` with the exit
code as its value when the row says why; and `reason_<code>` for the codes that the jobs' own records give for their
newest run, with how many failed so; when each failed job has such a record, `last_failure_ms` says when the last try
that failed had begun), `workload_image_pull_failed` when a row carries `image_pull_failed` (after the
same ten minutes, so a pull that the next retry clears passes quietly), and `workload_inventory_incomplete`
(which costs the owner nothing) for `truncated` or `unavailable`. A workload's
alerts go to its app's status when Fleet provides one (contracts/ops-v1/IMPLEMENTATION.md), otherwise to Fleet's own.
`workload_inventory.json`, `workload_apps.json` and `workload_job_failure.json` are synthetic fixtures; existing
fixtures remain frozen.

Optional `host_components` (at most two) compares the host with the pins the observer image was built with
(`platform/versions.json`): `k3s` from the node's kubelet version. Each row carries only its `state`: `current` (the pin
or newer), `outdated` (older than the pin) or `unknown` (unreadable). Fleet warns `host_component_outdated` on its own status
while any row is `outdated`; an image without pins sends no rows.

Optional `metrics` carries numbers only: cumulative CPU milliseconds from `/proc/stat`, load averages,
memory and swap bytes (available memory includes the ZFS ARC above `c_min`), statvfs of fixed filesystem roles
(`root`, `k3s`, `state`), summed byte counters of physical
interfaces (never their names), the kernel boot ID with uptime, and up to 16 workloads' CPU cores and working-set bytes
summed by monitoring alias (never Pod names). Counters are doubles because the wire profile has no 64-bit
integers; values stay below 2^53. A report without `metrics`, or with only some groups, is valid; an unreadable group is
absent, never zero. Fleet refuses impossible relations (idle above total, available above total, unsorted workloads)
and derives rates only between two reports of one boot. `node_metrics.json` is the synthetic fixture.

Each report overwrites one row. Only state transitions enter the change history (256 retained, 32 returned); metrics,
job runs and releases have bounded histories of their own ([Fleet](../../fleet/README.md)).

Newsletter observations include optional category counts, a monotonic unknown-record revision and the latest
delivery state/update time. Legacy receipts remain valid. `provider_accepted` means the provider accepted the send;
it does not prove inbox arrival. Home uses the revision for reminder dismissal, so a reduced count does not reopen
a dismissed batch. See [Dashboard state](../../docs/dashboard-state.md).
