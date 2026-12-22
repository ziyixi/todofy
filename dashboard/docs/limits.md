# Home quota configuration and budgets

These are the dashboard's configured Workers Free reference allowances, mirrored from `worker/src/limits.ts`.
They are account-wide observations, shared with every Worker, database and bucket in the account. The numeric
values, guard flags and source links below are executable documentation: `worker/test/limits.test.ts` checks them
against the implementation. Changing a configured allowance requires reviewing the provider's current primary
documentation and the code together; this page is not a live billing or account verification.

## 1. Configured quota rows

The Cloudflare view previews both Workers Free and Workers Paid allowances and lets the owner switch which plan drives
alerts and the automatic shed guard via `SwitchQuotaPlan`.

### 1.1 Workers Free

| Resource id | Period | Allowance | `limits.ts` value | Guard trigger | Source |
| --- | --- | --- | --- | --- | --- |
| `workers_requests` | day | 100,000 requests | 100000 | yes | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/#daily-requests) |
| `d1_rows_read` | day | 5,000,000 rows | 5000000 | yes | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| `d1_rows_written` | day | 100,000 rows | 100000 | yes | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| `do_requests` | day | 100,000 requests (HTTP, RPC, alarms) | 100000 | yes | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `do_duration` | day | 13,000 GB-s | 13000 | yes | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `do_rows_read` | day | 5,000,000 rows (SQLite) | 5000000 | yes | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `do_rows_written` | day | 100,000 rows (SQLite; each `setAlarm()` is one) | 100000 | yes | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `ai_neurons` | day | 10,000 Neurons (Workers AI, all models) | 10000 | no | [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| `r2_class_a` | month | 1,000,000 operations | 1000000 | yes | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| `r2_class_b` | month | 10,000,000 operations | 10000000 | yes | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| `d1_storage` | total | 5 GB per account | 5000000000 | no | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| `d1_database_max` | per database | 500 MB (the largest database is shown) | 500000000 | no | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| `do_storage` | total | 5 GB (SQLite-backed objects) | 5000000000 | no | [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| `r2_storage` | total (GB-month) | 10 GB-month (Standard storage only) | 10000000000 | no | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |

### 1.2 Workers Paid

Paid monthly rows track the Workers Paid subscription billing cycle (anchored on the 24th UTC from the 2026-11-24 upgrade, without resetting on the 1st of the calendar month). All Paid monthly rows keep `guardTrigger = no`: exceeding 80% used or 100% projected to the billing-period end (a row with today's exhaustion forecast, [design §20](design.md#20-usage-history), is judged by that forecast instead of the straight-line projection) emits owner alerts warning that spend limits would hard-block Workers / Durable Objects until the billing period ends, without auto-shedding daily apps (background batch jobs read `HomeService.ReadUsage` and yield separately). Durable Object requests exclude cross-Worker `WorkerEntrypoint` RPC calls identified by caller `namespaceId` != `scriptName`, and measure Analytics RPC invocations & alarms (Cloudflare Billing counts RPC sessions).

| Resource id | Period | Allowance | `limits.ts` value | Guard trigger | Source |
| --- | --- | --- | --- | --- | --- |
| `workers_requests` | billing cycle | 10,000,000 requests included | 10000000 | no | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| `workers_cpu_ms` | billing cycle | 30,000,000 CPU ms included | 30000000 | no | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| `d1_rows_read` | billing cycle | 25,000,000,000 rows included | 25000000000 | no | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| `d1_rows_written` | billing cycle | 50,000,000 rows included | 50000000 | no | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) |
| `do_requests` | billing cycle | 1,000,000 requests included | 1000000 | no | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `do_duration` | billing cycle | 400,000 GB-s included | 400000 | no | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `do_rows_read` | billing cycle | 25,000,000,000 rows included | 25000000000 | no | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `do_rows_written` | billing cycle | 50,000,000 rows included | 50000000 | no | [DO pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| `ai_neurons` | day | 10,000 Neurons free/day, pay-as-you-go beyond | 10000 | no | [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/) |
| `r2_class_a` | billing cycle | 1,000,000 operations | 1000000 | no | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| `r2_class_b` | billing cycle | 10,000,000 operations | 10000000 | no | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |
| `d1_storage` | total | 5 GB included per account | 5000000000 | no | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| `d1_database_max` | per database | 10 GB (the largest database is shown) | 10000000000 | no | [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) |
| `do_storage` | total | 5 GB included (SQLite-backed objects) | 5000000000 | no | [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| `r2_storage` | total (GB-month) | 10 GB-month (Standard storage only) | 10000000000 | no | [R2 pricing](https://developers.cloudflare.com/r2/pricing/) |

The dashboard uses decimal GB (10⁹ bytes). Usage/storage samples and their freshness come from their respective
provider datasets; an absent dataset is unknown, not zero, and storage without a new sample shows its last reading
with the time it was read. Storage references and straight-line projections do not establish a bill or a hard spending
cap. R2 operation classification follows `worker/src/usage.ts`: unclassified actions are conservatively counted as
Class A and remain explicitly unclassified in the view.

### R2 operation classification

The dashboard's accounting policy classifies the following `actionType` values from the usage dataset.
`usage.test.ts` requires every explicitly classified operation to remain documented.

| Class | Operations |
| --- | --- |
| A | `ListBuckets`, `PutBucket`, `ListObjects`, `PutObject`, `CopyObject`, `CompleteMultipartUpload`, `CreateMultipartUpload`, `LifecycleStorageTierTransition`, `ListMultipartUploads`, `UploadPart`, `UploadPartCopy`, `ListParts`, `PutBucketEncryption`, `PutBucketCors`, `PutBucketLifecycleConfiguration` |
| B | `HeadBucket`, `HeadObject`, `GetObject`, `UsageSummary`, `GetBucketEncryption`, `GetBucketLocation`, `GetBucketCors`, `GetBucketLifecycleConfiguration` |
| Free | `DeleteObject`, `DeleteBucket`, `AbortMultipartUpload` |
| Assumed A | `DeleteObjects` (the explicitly reviewed conservative bulk-delete classification) |

Other operations are conservatively counted as A and reported as unclassified. This mapping describes the
implemented observation policy, not a promise of provider billing behavior.

## 2. Guard and projection rules

Only configured trigger rows can enter automatic shed, at measured usage of at least 80%, held at least 70% on the
same UTC day. Display rounding cannot trigger it. Storage and Workers AI do not trigger; per-service capability and
acknowledgement still gate writes. Unknown usage cannot start a new shed, and an existing one expires rather than
being renewed without evidence. See [guard behavior](design.md#53-per-service-guard).

Daily projection is `used × 86400 / elapsed_seconds`, suppressed during the first three UTC hours. Monthly
projection is `used × period_days / elapsed_days`, suppressed during the first three days of the billing
cycle unless measured usage has already reached 20% of the monthly limit. Storage is not projected.
The UI labels this a straight-line estimate.

## 3. Executable resource bounds

- The edge handler authenticates/routes; aggregate work runs in HomeState. CPU regression thresholds live in
  `worker/test/runtime/cpu.test.ts` and `api-cpu.test.ts` and run without cached CPU results.
- `outboundPerTick()` derives the allowed call count from registered statuses/probes, guarded producers, the canary,
  bounded drift steps and the GitHub reads (`ACTIONS_CALLS_PER_TICK`, `CHANGES_CALLS_PER_TICK`,
  `LAYOUT_CALLS_PER_TICK` and `RELEASES_CALLS_PER_TICK`) and one service's refused settings
  (`SETTINGS_CALLS_PER_TICK`); the digest makes no call. Opening 发布 may read the
  production ledger itself, at most `RELEASES_CALLS_PER_VIEW` (6) GETs and only when its last read is two minutes old. The
  registry check holds it within `MAX_OUTBOUND_PER_TICK` (80) and an owner refresh within `MAX_OUTBOUND_PER_REFRESH`
  (48), the private catalog's probes included; the public registry's tests keep room in both for the largest private
  catalog Home accepts (`PRIVATE_CATALOG_ENTRIES_MAX`, 16 entries of one probe each), so a public change cannot push a
  private catalog over budget. Home ran within Workers Free's 50 subrequests until the owner sized it
  for the account's Workers Paid plan on 2026-12-10, so a new app needs no other app's room.
- Calls into other Workers are held apart within `MAX_WORKER_CALLS` (30): Cloudflare runs at most 32 Workers for one
  request on any plan, each service binding call counting as one. This is the tightest bound on the number of apps. The
  status reads and every `setGuard` always fit (`workerCallsPerTick()`); the canary, then a `listSettings`, take what
  the tick has left and otherwise wait for the next one (`roomAfterGuard()`). `setGuard` is called only when a level
  changes or is lost, so an ordinary tick makes them all. A new app with an Ops entry costs one status read, here and in
  the operation queue's refresh; when either check has no room left, the status reads have to be split over two
  invocations.
- The operation queue's calls (an app's runOp and getOpRun) happen in the Alarm, at most `queueOutboundPerAlarm()` an
  invocation (`queueWorkerCallsPerAlarm()` of them into other Workers), never in a tick. The drift check's steps after
  its first are Alarm invocations of their own, at most `DRIFT_CALLS_PER_TICK` (12) calls each; with differences standing
  that is about 70 calls each half hour, far within the Cloudflare API's 1,200 requests in five minutes.
- GraphQL responses are capped at one megabyte; fetches have deadlines. Usage refresh attempts are at most one per
  minute. Scheduled ticks are half-hourly; every producer status is attempted at most once per ten minutes.
- View sizes and actual SQLite reads are checked separately for ordinary fixtures and retained-decision stress.
  `VIEW_ROWS_READ_MAX` is a regression bound, not a universal billing or object-size limit.
- Home's assets pass through its Worker for authentication/private headers. Page polling, probes, Ops calls,
  analytics, drift and manual refreshes all consume their relevant resources; no fixed daily cost estimate covers
  every registered producer or owner session.

## 4. Usage history

Home keeps each per-period quota's UTC days, judges a day against the median of the same weekday in the four weeks
before (three times is high), and forecasts each monthly row of the active plan from the last seven complete days,
the windows of expected usage taken out; see [usage history](design.md#20-usage-history). These are estimates for
the owner and the ops agent, not a bill, and they never shed or stop anything.

Run `bazel test //dashboard:check` for acceptance. Historical measurements and live checks are scoped and dated in
[verification.md](verification.md); current configuration ownership is in [setup.md](setup.md).
