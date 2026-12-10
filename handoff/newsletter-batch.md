# Newsletter through Claude Message Batches

Branch: none
Status: follow-up
Updated: 2026-12-10

Owner decision 2026-12-10: cut Newsletter's API cost with the Batch API (half the token price) and keep every search and
fetch as it is (fewer searches or fetches would lower quality). Model Router's batch contexts landed first (archived as
`docs/history/handoff/2026-12-10-router-message-batches.md`); Newsletter's batch mode, the 06:00 schedule and the
7200 s research budget follow (`NEWSLETTER_BATCH=true` in the k3s deployment).

Live check before the Newsletter change, 2026-12-10 ~09:20 UTC through the owner console: three batch turns (Haiku with
web search, a second Haiku turn in the same context, Sonnet with web search) each finished in about 2 minutes from
submit to result (`duration_ms` ~120 s, including the poll cadence). The second turn read the first turn's cache
(21.7K cached input tokens), so turns within 5 minutes keep sharing it.

The 2026-12-10 batch run delivered at 06:27 PT with all 28 Router calls in batch (no streamed fallback), a Router
estimate of $1.38 against $2.11 the day before, and 5 of 6 stories published. Its body held 5 literal inline cite
tags (a writer copied citation markup into paragraph text; no earlier edition had any), and paragraphs have run about
twice the Codex-era length since the move to Claude (briefs ~550-930 characters against ~250-420). Editor answers now
drop inline cite tags, and the writer has explicit length targets with hard paragraph bounds (brief 300, deep 320
characters; deep at most 8 paragraphs).

## Remaining

1. The next runs: no inline cite tags in the body, shorter articles (brief about 350 characters, deep about 1000),
   no writer lost to the new paragraph bounds (a correction turn is fine), streamed fallbacks and delivery time.
2. The Console's cost page for those days: Newsletter's real cost against ~$1.7-2.2 a run before (expected ~half the
   token part; web search fees are not discounted).
