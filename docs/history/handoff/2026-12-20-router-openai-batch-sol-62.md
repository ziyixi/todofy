# Add OpenAI Sol 6.2 Route, OpenAI Batch API Support, and Rebalanced Monthly Budget

Branch: feat/router-openai-batch-sol-62
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Registered `openai/gpt-6.2-sol` in `model-router` catalog and pricing, and exposed it in `packages/model-router-client/src/caller-models.json` alongside `openai/gpt-6-luna` and `openai/gpt-6.1-terra` for `private-jobs` while keeping all existing Claude routes and options intact.
- Implemented OpenAI Batch API (`/v1/files` JSONL upload, `/v1/batches` 24h `/v1/responses` creation, status polling, output/error file decoding at 50% batch token pricing, and cancel) in `model-router/worker/src/providers/openai.ts`, `usage.ts`, `pricing.ts`, and `private-batch.ts` alongside existing Anthropic Message Batches.
- Rebalanced `model-router/worker/src/budget.json` to raise OpenAI monthly capacity (`$60` in `2026-12`, `$100` base from `2027-01`) while preserving December 2026 Anthropic headroom (`$115`) and satisfying `contracts/model-budget-v1`.
- Added unit and Miniflare runtime tests covering `openai/gpt-6.2-sol`, OpenAI Batch end-to-end submission/settlement/cancellation/spend-limits, and dynamic spend alert fixtures.
