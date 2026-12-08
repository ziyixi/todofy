# Mailsort comparison run: read a week of counts

Branch: none
Status: follow-up
Updated: 2026-12-07

## Remaining

1. After the release, Mailsort's Ops status shows `comparison_7d_total` growing with each Claude batch and Router's
   usage lists `claude-haiku-5-5` requests from Mailsort.
2. After about seven days (from 2026-12-08), read `comparison_7d_*` on Home's Mailsort tile. Agreement and especially
   `p1_missed` (P1 mail Haiku would have archived) decide it; report the numbers to the owner with a recommendation.
3. If the owner switches: select Haiku in Mailsort's settings (and Todofy's per-mail model if the owner wants the same),
   then remove `COMPARISON_MODEL` from mailsort/wrangler.toml so the extra requests stop. If not: just remove the var.

Archive this file once 3 is done.
