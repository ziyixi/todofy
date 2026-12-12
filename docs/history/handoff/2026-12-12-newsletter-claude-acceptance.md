# Newsletter on Claude: live checks after release

Branch: none
Status: abandoned
Archived: 2026-12-12

From 2026-12-12 the Newsletter runs on the Codex subscription's `gpt-6.2-sol` (change archived as
`docs/history/handoff/2026-12-12-newsletter-codex-sol.md`), so the Claude checks below were dropped.

## Remaining (dropped)

- The next three scheduled runs after the Router change archived as
  `docs/history/handoff/2026-12-05-claude-schema-limits.md`: no writer or reviewer lost to `MODEL_INVALID_ANSWER`, and
  published stories back near the Codex level (5-6 a day with one deep read in the 2026-12-01..04 runs). From
  2026-12-06 the runs use `claude-haiku-5-5` (owner's choice on cost, change archived as
  `docs/history/handoff/2026-12-05-newsletter-haiku-model.md`): compare cost and published stories with the Sonnet run.
- Mailsort and Todofy choose their model in their own settings pages (runtime, not code). On 2026-12-04 Mailsort moved
  to `claude-sonnet-5-5` (medium), Todofy's per-mail summaries to `claude-sonnet-5-5` and its daily report to
  `claude-opus-5-5`; check their per-call cost after a week (Mailsort keeps its own monthly Claude limit).
- From the change archived as `docs/history/handoff/2026-12-07-newsletter-writing-model.md` (Sonnet writes, Haiku
  finds, selects and reviews; corrections name the failing fields): over the two runs after 2026-12-08 no writer lost to
  `MODEL_INVALID_ANSWER`, published stories near the Sonnet run (4+ of 6), and cost near $2 a run on the provider's
  bill. The Router's Haiku estimate runs about twice the bill (it prices a tool loop's summed input on the above-100K
  card, while the provider prices each sampling step); judge cost from the Console.

## Done

- 2026-12-08 07:00 PT, first run with Sonnet writing and Haiku discovery, selection and review: delivered in 17.5 min,
  no failed model call (31 calls). 6 selected, 5 published (one deep read, four briefs), 1 deferred; the Sonnet-only
  run on 12-05 published 4 briefs and the Haiku runs 2. Router estimate $2.74: writer $1.07 (7) and repair writer
  $0.35 (4) on Sonnet; discovery $0.96 (8), selection $0.01, reviewer $0.22 (7), repair reviewer $0.12 (4) on Haiku,
  whose estimate runs about twice the bill, so near $2.1 billed.
- 2026-12-07: Claude got a Router-side monthly limit, `ANTHROPIC_MONTHLY_LIMIT_USD` = 150 on the estimate (change
  archived as `docs/history/handoff/2026-12-07-anthropic-monthly-limit.md`), above the Console's $90 monthly spend limit.
- 2026-12-07 07:00 PT, second Haiku run: delivered in 16.4 min, Router estimate $1.71 (5.01M input, 3.58M cache
  reads, 176K output). 6 selected, 2 published (one deep read, one brief), 4 deferred: two writers failed
  `MODEL_INVALID_ANSWER` on both turns. By purpose: discovery $0.88 (8 calls), selection $0.01, writer $0.37 (7),
  reviewer $0.35 (4), repairs $0.09.
- 2026-12-06 07:00 PT, first run on `claude-haiku-5-5` (after the schema-limits change): ready and delivered in 16.3
  min, estimated $1.82 (5.74M input of which 4.25M cache reads, 155K output; most calls in Haiku's above-100K price
  tier). 6 stories selected, 2 published as briefs: three writers failed `MODEL_INVALID_ANSWER` on both turns (7 of
  28 Router calls), one was withheld by review. Discovery, selection and review had no failures.
- 2026-12-05 07:00 PT, first scheduled run on `claude-sonnet-5-5`: ready and delivered (provider accepted) in 11.9
  min (Codex runs 12-01..04: 16.6-20.9 min). Router: 31 calls (Newsletter counts 28 model calls, one failed),
  4.91M input of which 3.45M cache reads and 1.46M cache writes, 63K output, estimated $4.98 including web search;
  cache writes are about 73% of it. The Router's reference estimate for the earlier Codex runs was $2.8-3.4.
  Every collection context finished with at most one correction turn. 6 stories selected, 4 published as briefs, no
  deep read; one was withheld by review (its facts could not be verified, also seen with Codex on 12-04), one writer
  failed `MODEL_INVALID_ANSWER` after its correction turn (addressed by the change archived as
  `docs/history/handoff/2026-12-05-claude-schema-limits.md`).
- 2026-12-04 15:07 PT, released Router (main `fdf35928`), owner console identity, `claude-sonnet-5-5` research
  context on a public question: turn 1 searched and opened two pages (7 s, 93.5K input of which 50.0K cache reads and
  43.5K cache writes, 340 output); turn 2 corrected the answer from the kept history (3 s, 43.5K cache reads, 103
  writes, 55 output, about $0.005); close returned OK and a later turn got `CONVERSATION_CLOSED`. Turn 1 showed no
  cost estimate: a streamed tool loop's cache-write split stays at message_start, fixed in the Router change archived
  as `docs/history/handoff/2026-12-04-claude-stream-cache-cost.md`.
Released by the Router/Newsletter change archived in `docs/history/handoff/2026-12-04-newsletter-claude-model.md`.
