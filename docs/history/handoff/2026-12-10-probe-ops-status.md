# Home reads an app's OpsStatus from its public probe

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- A `public_http` status may carry `body: "ops_v1"` (registry-types.ts `PublicProbe`): the probe then reads its passing
  answer, at most 32 KiB, as a contracts/ops-v1 `OpsStatus` (ops-client.ts `asAnyStatus`); an answer that is not one
  fails the probe as `content_type`. The probe document keeps the status (`ProbeDoc.status`), and HomeState treats it as
  that entry's app status (`probe.ts probeStatusDoc`, `statusDocs`), from that probe's time.
- With it, the entry is judged as an ops_v1 one after its probe: signals (holds, `degraded` alone), top signals, a
  counter tile metric, attention items per signal (digest.ts `probed`, `app_down` when down; the probe's own failure stays
  the entry's item, no `app_unreachable`), and a row in the backup overview (`last_backup_at`, second copy,
  verification counters).
- Registry checks: `body` needs `content_type` `application/json` and `expect` `[200]`, only on a `public_http` status;
  such an entry may name `app_only_signals` and a counter metric. The private catalogue accepts the field.
- Labels for two codes a probed app reports: `runtime_unreachable`, `encrypted_unlocked_long`.
- Docs: dashboard/docs/setup.md (supplemental entries), docs/service-catalog.md (`public_http` row).

## Why

The design for new-app onboarding (step 6): an app Home cannot bind (a private one) reported only 200/503, so its
signals never became attention items and the backup overview had no row for it.

## After merge

- Home re-releases in the Private lane. Nothing changes until the private catalogue sets `body` on an entry and that
  app answers an `OpsStatus` with 200 (a private follow-up, tracked in the private repository's handoff).
