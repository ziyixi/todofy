# Confirm unread sorting and open affected apps from Home

Branch: codex/h51-mail-overview
Status: in-progress
Updated: 2026-12-23
Area: mailsort, dashboard

## Done

- Checked the existing Gmail listing, unread batch, write ledger and overview facts.

## Remaining

- Show the unread count before a manual start and let the owner stop the selected batch.
- Name the apps that need attention on the first line of Home and open their details.

## Merge order

- This work follows the shared charts. Each branch keeps its own handoff.

## Evidence

- Synthetic tests pending.

## After release

- Verify the read-only status pages at phone width. Do not trigger a live batch for this check.
