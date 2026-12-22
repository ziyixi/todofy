# Dates that end with 2026

Branch: claude/project-thread-wn5opx
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Model Router prices: Google's page names both rates of Gemini 3.8 Flash, the introductory one through 2026-12-31 and
  twice that from 2027-01-01. `pricing.ts` holds both and changes over at 00:00 UTC on 2027-01-01, where the budget month
  also turns; nobody has to edit it on the day. Gemini 3.5 Flash-Lite keeps its price.
- EDGAR is closed on 2026-12-24 by executive order while NYSE trades until 13:00
  ([SEC announcement](https://www.sec.gov/submit-filings/edgar-news-announcements/edgar-will-be-closed-dec-24-2026-dec-25-2026)).
  The day is in `contracts/research-clock-v1/calendar.txt` and in the research SDK's `us_federal_holidays`. It only
  matters for a row without a filing date.
- Three planning UI test files compared written dates with the real clock's year, so they would have failed on every branch
  from 2027-01-01. They now fix the day.
- Searched both repositories for years and expiry dates that end by March 2027, and ran the tests with the clock at
  2027-01-02. The pull request lists what was read and what the run found. The private part has its own record.

## Checks after the merge

- Model Router's deployed version is the merged commit's or newer.
- On 2027-01-01 (UTC) a Gemini 3.8 Flash call's recorded cost uses the new rate; nothing has to be done for it.
