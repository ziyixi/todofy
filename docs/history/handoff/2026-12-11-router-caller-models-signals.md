# Model Router caller model lists, unknown-usage accounting and new Home signals

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- Each Router caller uses only the models in its own list (`catalog.ts` `callerModels`), and its catalog lists only
  those. Every caller but the owner's console is refused `xhigh`/`max` effort and more than 32000 output tokens.
- On top of the model budget contract (`model-router/worker/src/budget.json`: Anthropic $95, OpenAI $10, Gemini $5
  and each caller's cap): a call without a known estimate counts its reserved amount against its provider's stop and
  its caller's cap; a failed read of the month's ledger refuses new calls, also in a new isolate of the private route.
  Private callers reach only their stateless route, so the engine object's private-caller paths are gone.
- The private callers' route honours `pause_background_callers`, reading it at most once a minute per isolate.
- Mailsort's request records keep metadata and usage only, like the private callers'.
- The Newsletter machine credential accepts an optional second slot, `MODEL_ROUTER_NEWSLETTER_TOKEN_PREVIOUS`.
- New Model Router Ops signals `provider_auth_failed`, `anthropic_spend_80`, `api_spend_limit`,
  `caller_spend_limit` and `machine_credential_short`, read against `budget.json`'s stops and caps, and a month
  estimate counter per provider beside the budget premise counters.
- The Codex gateway's `/healthz` adds `login_state` from its own calls. The status daemon reports an `invalid` login
  as degraded health; Fleet shows it as `codex_login_invalid`, and a release is not held for it.

## Next

- The live checks after release are in `handoff/router-caller-models-acceptance.md`.
