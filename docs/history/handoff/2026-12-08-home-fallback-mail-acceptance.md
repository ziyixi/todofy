# Home fallback mail: setup and first mail

Branch: none
Status: abandoned
Archived: 2026-12-08

## Remaining

1. Owner: in Resend, an API key with sending access only, limited to the domain the Newsletter already sends from;
   put it and a sender on that domain in the GitHub environment secrets `DASHBOARD_ALERT_MAIL_API_KEY` and
   `DASHBOARD_ALERT_MAIL_FROM` (dashboard/docs/setup.md). Claude does not handle the key.
2. The next Home release after that uploads both; the tick log shows `alert_mail` `quiet` (or `sent` when a condition
   holds) instead of `not_configured`.
3. The first real mail arrives at the owner's address with codes and ids only.

Retired on 2026-12-08 at the owner's request before acceptance (the mail went out, three a day, and the owner
found it noisy); see 2026-12-08-home-mail-retired.md.
