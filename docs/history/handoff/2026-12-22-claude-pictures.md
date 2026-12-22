# Pictures for Claude in the Model Router

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- The owner decided on 2026-12-22 (21:17Z) that every API call goes back to Claude; only the Newsletter stays on the
  Codex gateway. The bookshelf reads scanned pages off their pictures, and the Router took pictures only for OpenAI's
  models. It now sends them to Claude's as well: base64 blocks before the text, the order Claude reads best.
- One picture counts at most 4,784 input tokens with Claude and 3,000 with OpenAI (`pictures.ts`); a call's reservation
  uses the figure of its provider.
- `books` may name `claude-haiku-5-5` and `claude-sonnet-5-5` beside the three OpenAI models, which stay.

## Merge order

This change is live first. Only then does the bookshelf ask for the two Claude models: a Router without them answers
`MODEL_NOT_ALLOWED`, and every scanned page would wait.

## Budget

A page on Sonnet costs at most about 0.106 dollars as the Router reserves it (4,784 picture tokens and some 1,800 of
prompt at the dearest input rate, 8,000 of output), so `books` counts 0.11 a call instead of 0.08. Its monthly cap stays
4.5 dollars; January's worst case is 99.98 of 100.
