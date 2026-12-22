# Newsletter daily rerun

Branch: claude/project-thread-pnwtz7
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Incident

The 2026-12-21 edition was not delivered. The Codex gateway was being released from 14:00:21Z to 14:01:27Z. The 06:00 PT
run read its feeds first and called the model for the first time at 14:01:08Z. By 14:01:17Z all eight discovery items
and the selection had failed, each after one try, and the run was `blocked` with `no_publishable_content`. The console
holds no model call for the run, so no context had opened.

- The Router answered `INTERNAL` for an executor behind an edge error page (read from the code: a context call's
  `HttpResponseError` became an internal error). The editor read that as `invalid_output` and did not try again.
- The 07:00 to 09:00 invocations send the same request key, got the same ended run back and stopped.

## Change

- Router: an edge's 5xx page is `UNAVAILABLE`, and a context call passes on the executor's own code and reason.
- Newsletter editor: a context that could not be opened is tried again every 10 s for up to 150 s. No turn has run by
  then, so none is repeated. A refusal of the caller is not tried again.
- `newsletter-trigger`: a daily run that ended without an edition is replaced at the next hourly invocation, five runs a
  date at most. One delivery per date stays the guard. `newsletter-daily` runs hourly from 06:00 to 20:00 PT.
- The console and the Notion journal count each of the date's daily keys as its scheduled run.
- Not changed: a gateway release still does not drain Newsletter. Tolerating the short absence covers it without tying
  the gateway's own repair releases to Newsletter's gate.

## Checks

Unit tests of the Router, the Newsletter and the deployment controller.

Live, on 2026-12-21 PT: the Router and the VPS services ran the merge commit from 16:59. The 17:00 invocation started
the date's second run, which ended `ready` after 23 minutes with 25 completed model calls. The console shows it as the
date's scheduled run. The edition was accepted by the provider once, at 17:23, and reached `newsletter_today`. The
18:00 invocation started no run and sent nothing. The failed-job and overdue-delivery signals cleared.
