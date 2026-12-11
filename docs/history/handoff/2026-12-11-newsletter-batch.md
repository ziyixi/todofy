# Newsletter through Claude Message Batches

Branch: claude/project-thread-m1hsgw
Status: merged
Updated: 2026-12-11
Archived: 2026-12-11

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

## Results

- 2026-12-11 run: 06:00-06:28 PT, delivered; 29 Router calls, all submitted as batch turns. Router estimate $1.31
  (12-10 $1.38, 12-09 streamed $2.11). No inline cite tags. Section lengths fell to the targets: briefs 194-279
  characters (12-10: 651-883), the deep piece 567 characters in 6 paragraphs (12-10: 774). Two writers needed a
  correction turn and both recovered, so no writer was lost to the paragraph bounds. 4 of 6 stories published: one was
  withheld by review, and one writer was lost because a single AwaitTurn call failed with `DEADLINE_EXCEEDED` after
  about 3 minutes (the Router then recorded the batch turn as cancelled when the context closed). One deep writer
  reran streamed at 06:26 PT because the VPS release drained the worker, as designed.
- Console, 2026-12-10 UTC (the first batch day): $1.57 for the whole organization (Haiku $0.51, Sonnet $0.62, web
  search $0.43) against $1.83 on 12-09 (Sonnet $1.05). Sonnet, almost all of it Newsletter's writers, fell by 41%;
  search fees are not discounted.
- A batch turn now survives a failed check: the editor keeps polling after a failed AwaitTurn, reruns the job
  streamed after three failed checks in a row, and still ends at once on a refused caller (authentication,
  permission, quota, invalid argument).
