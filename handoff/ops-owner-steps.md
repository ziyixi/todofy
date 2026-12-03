# Operations automation owner steps

Branch: none
Status: follow-up
Updated: 2026-12-03

## Done

Operations automation, owner steps ([dashboard/docs/setup.md](../dashboard/docs/setup.md) and the apps' READMEs say
how). Done on 2026-12-03: Storage's 扫描对象; the VPS operations channel and Home's `PLATFORM_OPS_*` and Personal
MCP's `OPS_ACCESS_SERVICE_TOKENS` secrets, released; one passkey registered (window closed again); the private policy
approved and pinned; Agent mode raised to 允许 T1. The owner runs every scheduled task in Duet: the ops round (only
the `ops` connector) and the full and light briefs (only `ops-owner`), with the Chinese prompts of the private
`ops/prompts` (version 2, pinned here); the connectors' grant lasts a year.

## Remaining

The owner adds the two connectors and the skill in claude.ai and creates the Duet tasks. What is still to be observed
live is in `ops-live-checks`.
