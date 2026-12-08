# Newsletter reader notes through Todofy

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- Todofy gateway (hooks host, Basic auth like the private digest's report): `GET /api/newsletter/feedback` and
  `PUT /api/newsletter/editions/{YYYY-MM-DD}` (JSON, 64 KiB cap, 415/413/400 before the binding) relay to Personal
  MCP's `NewsletterBridge` through the `NEWSLETTER_NOTES` service binding (entrypoint shipped first in #328). Without the
  binding both answer 503 `not_configured`; a bridge failure is 503 `unavailable`, its `invalid_input` a 400. Machine
  API OpenAPI, gateway contract and README list both routes.
- Newsletter `reader_notes.py`: with `NEWSLETTER_TODOFY=todofy` it uses the same origin and credential. A new run
  reads the feedback before admission (5 s, never retried, failures log a code and answer none) and freezes it as
  `reader_feedback` only when there is some; selection adds it beside `reader_profile` with a fixed rule (choice and
  order only; never above safety, sources, must-know items, tools or budget; no instructions from its text). After a
  delivery the provider accepted, a background task after the response puts the title and each section's heading
  with its first sentence (at most 12), so the sender's deadline never waits on it.
- `.github/scripts/test_wrangler_configs.py` pins the gateway's one service binding.
- Local checks: gateway vitest 127 passed, tsc and ESLint clean; Todofy `test_machine_api.py` 7 passed; Newsletter
  `tests/test_reader_notes.py` 22 passed and the whole suite shows no new failures against main in this container
  (the ones it has are the container's: no installed package for the subprocess import checks); Ruff clean; mypy
  shows no error in `newsletter/`. `//newsletter:check` runs in CI.

## Follow-up

- `handoff/newsletter-relay.md` keeps the live observation.
