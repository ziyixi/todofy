# Anthropic bill: first real read

Branch: none
Status: follow-up
Updated: 2026-12-08

## Remaining

1. After the Router release, Home's Model Router tile shows `anthropic_billed_month_usd` and
   `anthropic_estimated_month_usd` within a few minutes, and no `anthropic_billing_failed`.
2. 2026-12-08 01:30 UTC: `anthropic_billing_failed` = 1 after the first read. Read `anthropic_billing_status`: 401 or
   403 means the key has no Admin API access (the Console organization is an individual one); report to the owner and
   decide between converting it to a team organization in the Console or removing the secret. 400 is our request: fix
   it. Do not retry harder: the code already waits an hour between attempts.
3. Compare the billed total with the Console's cost page once; if they agree, note the estimate/bill ratio in the
   Router's cost notes and archive this file.
