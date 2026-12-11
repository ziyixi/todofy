# Critical paths of the Python services, the release tooling and the website tested (second batch)

Branch: claude/project-thread-w41q3w
Status: merged
Archived: 2026-12-11

Second batch after `2026-12-11-test-coverage-1.md`: each critical path listed against the tests that really assert it,
tests only for the uncovered ones. Most paths were already covered (evidence per path stayed in the thread's notes).

## Done

- Newsletter: real mail is never sent unless sending is switched on with key, sender and recipient set;
  `NEWSLETTER_ALLOW_SEND` is on only for an exact `true`; a fixture (rehearsal) edition is refused before it takes the
  day's send slot; a database is never reopened in the other mock/live mode.
- Platform: a held release blocks new releases, only a held release can be continued, one resume ID resumes once, and
  nothing is closed or applied after each refusal.
- Codex gateway: stopping the app closes every open model context and removes its workspace.
- py-access: assertions without `iat`, `iss` or `aud`, or with another app's bare-string audience, are refused for both
  caller types.
- research-datasets: a same-size tampered part fails with `INTEGRITY` on every fresh session and is never cached.
- Worker release: `control.py` refuses an off-main ref and contradictory modes before any provider client or step
  output; a refused hostname guard deploys nothing; a failed deploy is never read back as deployed.
- Deploy vars and cf-guard: wrangler never starts while the commit, repair source or a switch var is missing or
  invalid (only the setting's name printed); one refused config fails a multi-config run in any order.
- Website: an archived or trashed Notion page is never published and an unknown status stops the build; the relay
  dispatches only the fixed inputs, once, and reports refused vs unconfirmed dispatches; recovery refuses a live
  version not descended from the trusted baseline; a deploy or rollback that does not take effect fails before hostnames
  are applied; the release ledger's GitHub records carry the full SHA and never echo response bodies.
- The private application's pin: its two retried tests fixed, its notes and ops critical paths tested, and its notes
  backup fixed to fail closed when the newest backup record is missing (details in its own archive).

## Next

- The private application's areas that Lean work is changing get their tests once that lands (listed in its archive).
