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

## Remaining

1. The first batch runs (06:00 PT): delivered before 08:00, run length, how many turns fell back to streamed (Router
   records with `batch` false for app `newsletter` during the run), published stories against the 12-08..10 runs
   (5 of 6 published, ~17 min).
2. The Console's cost page for those days: Newsletter's real cost against ~$1.7-2.2 a run before (expected ~half the
   token part; web search fees are not discounted).
