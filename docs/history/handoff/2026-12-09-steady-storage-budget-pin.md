# Pin the private application's larger steady Storage budget

Branch: claude/project-thread-h3l32y
Status: merged
Archived: 2026-12-09

## Why

- The private application's steady daily Storage budget (8,000 requests) was sized for the Workers Free era's daily
  allowance. The account pays per month, and a spent day stopped its hourly checkpoints until 00:00 UTC.

## Done

- Pins the private change: the default is 50,000 requests a day, kept only as a guard against a runaway loop.
