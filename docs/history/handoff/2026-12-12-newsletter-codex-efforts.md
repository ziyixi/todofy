# Newsletter reasoning effort per editorial job

Branch: claude/project-thread-p818xu
Status: merged
Archived: 2026-12-12

## Done

- After the move to the Codex subscription's `gpt-6.2-sol` (change archived as
  `docs/history/handoff/2026-12-12-newsletter-codex-sol.md`), the Newsletter sent no effort, so every job ran at the
  model's own default, `low`. The owner chose on 2026-12-12: discovery and selection at `medium`; writer, reviewer and
  both repairs at `high`.
- `NEWSLETTER_EFFORTS` (`settings.efforts`): comma-separated `purpose=effort` pairs over `usage.PURPOSES`, each job
  once, efforts `low`, `medium` or `high` only (the Router keeps `xhigh` and `max` for the owner console). Startup
  refuses anything else. A job not named sends no effort. The pairs freeze into the run snapshot as `inputs.efforts`
  (absent when empty, so earlier snapshots read the same), and `ModelEditor` sends the current job's effort when it
  opens the job's context. The k3s Deployment sets the owner's choice.
- Each research context still lives at most 840 s (both turns); higher effort makes turns slower, so watch for
  `MODEL_TIMEOUT` in the first runs.

## Remaining

Live checks after release are in `handoff/newsletter-codex-sol-acceptance.md`.
