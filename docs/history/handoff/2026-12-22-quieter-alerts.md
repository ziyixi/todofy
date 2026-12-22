# Fewer repeated and false ops items

Branch: claude/project-thread-s3dfq9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Storage repeats its object scan by itself: six days after the last complete one, twelve hours after a failed one, an
  hour after a new connection (`storage/worker/src/scan.ts` `repeatDue`). `scan_stale` (seven days) opened every week
  because only a person or `scan_sizes` started a scan.
- Mailsort's provider signals say what the Router answered: `http_status`, `rpc_code`, 1 for the reason and `age_hours`
  since the first failure in a row (`mailsort/worker/src/model-error.ts`). They had no metrics.
- `ops_fix_list` gives each fix and each item to explain its `signal`: whether it is still there at Home's last look, when
  Home last saw it and its evidence now. A plan could be handed out for a signal that was long gone.
- A harmless rule may name another source's open item (`explained_by_others`), so one failure that two apps report is
  one item to handle. It is a new field of `dashboard.ops.v1.Rule`; `explained_by` keeps its format.
- The Newsletter's `newsletter_delivery_overdue` carries `daily_job_failed` when the job that starts the day failed.

## Remaining

- The policy's rules that use these are in the private repository and follow in the next pin: Home refuses a policy
  with a field its parser does not know, so this part is on `main` first.

## Merge order

This public part, then the private change with its pin.

## Evidence

- `//storage/worker/test/...`, `//mailsort/worker:check`, `//fleet/worker/test:report_test` and the lint of the three.
- Home: `ops-policy_test`, `ops-agent_test`, `guardrails_test`, `items-store_test`, `runtime_ops-agent_test`, lint.
- `//proto:breaking` against `main`: no breaking change.
- The next private policy passes `//dashboard:ops_policy_cli --check` built from this part.

## After release

- Storage's next object scan starts without a person, and `scan_stale` does not open.
- The next fix run's list carries `signal`.
