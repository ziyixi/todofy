# Anthropic bill: first real read

Branch: none
Status: follow-up
Updated: 2026-12-07

## Remaining

1. After the Router release, Home's Model Router tile shows `anthropic_billed_month_usd` and
   `anthropic_estimated_month_usd` within a few minutes, and no `anthropic_billing_failed`.
2. If `anthropic_billing_failed` stays: the Console organization may not allow Admin API reads with this key (an
   individual organization); report to the owner and decide between an organization setup in the Console or removing
   the secret. Do not retry harder: the code already waits an hour between attempts.
3. Compare the billed total with the Console's cost page once; if they agree, note the estimate/bill ratio in the
   Router's cost notes and archive this file.
