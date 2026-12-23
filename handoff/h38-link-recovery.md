# Links recovery from a D1 backup

Branch: codex/h38-link-recovery
Status: in-progress
Updated: 2026-12-23
Area: links, backup, rebuild

## Done

- Compared the existing Links backup and owner tool with the D1 recovery implementation and the current rebuild drill.

## Remaining

- Restore only empty D1 databases with a persistent marker, checked parts and restartable writes.
- Keep the redirect path read-only and prevent mutations before recovery through the owner and program entrypoints.
- Retain the meaningful restore tests as Links moves off its old tool. Verify the unfiltered local rebuild drill with synthetic data.

## Merge order

- Preserve the current drill and the earlier service additions. Land this shared host before the other D1 clients.

## Evidence

- Local checks pending.

## After release

- Verify the normal main checks. No live backup or external service is used by the drill.
