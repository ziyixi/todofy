# Renovate security fixes and clean pull request lists

Branch: claude/project-thread-lethzq
Status: merged
Archived: 2026-12-12

## Done

- Owner 2026-12-12: the weekly dependency run handles Renovate's pull requests as well as its issues, so the
  repository's pull request and issue lists stay clean.
- The three red Renovate security pull requests land here instead of waiting for the first weekly run:
  - pillow 12.3.0 → 13.0.0 and pyarrow 22.0.0 → 23.0.1 (root uv constraint pins, `uv lock` with uv 0.13.4).
    Release notes checked: Pillow 13 removes nothing the Newsletter charts use (RGB images, ImageDraw, FreeType
    fonts); pyarrow 23 only removes `Array.format`, which nothing calls.
  - postal-mime 3.0.1 → 4.0.8 (pnpm catalog). Mail Hero's parse options are unchanged; the 4.0.0 breaking changes
    (Node 20, a wider `disposition` type, the ESM path) need no code change. 4.0.5 keeps the line endings of 7bit
    parts, so the attached message in the `needs_review_attached_message` golden fixture is 60 bytes instead of 56
    (CRLF kept): fixtures rewritten with `npm run contract:update`, Todofy's consumer contract tests read them.
  - Local: Mail Hero tsc and the parser, contract, pipeline, large-message and security tests (62) passed;
    `test_dependency_workspaces` passed.
- `.github/renovate.json`: every group the weekly run does (`deps:pass`) needs dashboard approval, so Renovate opens
  pull requests only for security fixes and the automerge groups; `vulnerabilityAlerts` keeps
  `dependencyDashboardApproval: false` so a security fix always opens at once. Validated with
  `renovate-config-validator --strict`.
- docs/dependency-upgrades.md: the weekly run's work list is the dashboard's "Pending Approval" and "Ignored or
  Blocked" entries; new step 6 "Leave the lists clean" (every `renovate[bot]` pull request merged or closed, the
  Dependency Dashboard the only Renovate issue, the one exception a security fix that truly cannot land); only
  `renovate[bot]` pull requests and issues are the run's.
- The weekly scheduled task was replaced by one whose prompt carries the clean-lists step (a new-session-per-run
  task's prompt cannot be edited).

## Next

- Natural-run acceptance stays in [handoff/dependency-upgrades-acceptance.md](../../../handoff/dependency-upgrades-acceptance.md).
