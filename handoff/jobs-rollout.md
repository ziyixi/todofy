# What is left of the backup layouts before the job framework

Updated: 2026-12-24
Area: jobs, model-router, mailsort, watch
Check: agent: delete Model Router's part from 2026-12-30 on, Mailsort's and Watch's near the end of January 2027

Every scheduled job runs on the framework ([docs/jobs.md](../docs/jobs.md)) and keeps its times: read on Home on
2026-12-24.

## Remaining

- Model Router's former copies (`daily/`, `manual/`) expire by two lifecycle rules in `infra/storage.tf`. From 2026-12-30
  both prefixes are empty: then delete the two rules, and the section on the former layout in
  `model-router/docs/backup.md`.
- Mailsort's and Watch's former backups stay as long as before: the newest 30 count both layouts. Delete the sections on
  the former layout in their `docs/backup.md` with the last one, near the end of January 2027.
