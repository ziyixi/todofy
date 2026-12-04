# Newsletter and the Router move from Codex to Claude

Branch: claude/project-thread-fnpplh
Status: in-progress
Updated: 2026-12-04

## Why

The owner's Codex subscription ended on 2026-12-04, and the owner asked to move every model call to Claude. The
owner chose Claude Sonnet 5.5 for the Newsletter.

## Done on this branch

- Router catalog: `claude-sonnet-5-5` (Claude Sonnet 5.5, efforts low to max), with prices and reservation rates.
  Claude usage now adds web searches at $10 per thousand to the estimate.
- Router contexts for Claude: `CreateConversation` accepts a Claude model and keeps no executor state. Each successful
  turn writes the sent messages and Claude's returned content to private R2 (`conversations/<id>.json`), and the next
  turn sends it back unchanged. Close and expiry delete it. A failed turn is not written.
- Web research uses the server tools `web_search_20260318` and `web_fetch_20260318` (direct calls only). A successful
  fetch counts as an opened URL; a successful search sets `searched`. `pause_turn` resumes within the same turn (at most
  8 times) and adds up the usage.
- If the API refuses the constrained JSON format on a research context's first turn, the Schema goes into the system
  prompt for the whole context; the Router still checks the answer against the caller's own Schema. Keywords Claude's
  grammar rejects are dropped from the provider copy only.
- The external Newsletter token may call Codex and Claude models (still no other provider, no embeddings).
- Newsletter default model and the k3s `NEWSLETTER_MODEL` value are `claude-sonnet-5-5`; docs updated.
- Checks: Router tsc, eslint and vitest (210 tests, including a workerd runtime test of a two-turn Claude research
  context with R2 history and close) passed locally.

## Remaining

- Branch `CI gate` green, merge `main` in, rerun, squash-merge, same-SHA reconcile.
- After merge: one live Claude research context through the Router, then the first scheduled Newsletter run on
  Claude; compare cost and quality with the Codex runs.
- Mailsort and Todofy pick their model in their own settings pages (runtime, not code); switch them there.

## Merge order

Independent of the other open branches. Merge on a weekday; the VPS release drains the Newsletter first.
