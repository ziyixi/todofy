# Newsletter runs on Claude Haiku 5.5

Branch: claude/project-thread-fnpplh
Status: in-progress
Updated: 2026-12-05

## Done

- The owner chose Claude Haiku 5.5 for the Newsletter on 2026-12-05 for cost, after the first Sonnet 5.5 run cost
  about $5 (see `handoff/newsletter-claude-acceptance.md`). `settings.DEFAULT_MODEL` and the k3s `NEWSLETTER_MODEL`
  are `claude-haiku-5-5`; README, live-acceptance doc, `.env.example` and the two tests that pin the default follow.
  The Router already lists `claude-haiku-5-5` (efforts low to high; the Router's context default `medium` applies)
  and lets the Newsletter caller use any Claude model.
- Live check before the change, released Router (main `ea8fee23`), owner console identity: a `claude-haiku-5-5`
  research context with an output schema searched, opened two pages and returned schema-valid JSON (15 s, 43.7K
  input of which 15.0K cache reads and 28.7K cache writes, 1.5K output, about $0.014); turn 2 rewrote the answer from
  the kept history (29.8K input, 28.7K cache reads, about $0.0005); close returned OK.

## Remaining

- Main CI, VPS release of the Newsletter image and k3s manifest, same-SHA reconcile.
