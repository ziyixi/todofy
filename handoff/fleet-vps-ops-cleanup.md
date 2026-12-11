# Remove Fleet's per-app VPS status adapters

Branch: claude/project-thread-jczo2x
Status: ready-to-merge
Updated: 2026-12-11

## Done

- `fleet/worker/src/ops.ts` drops `NewsletterOps` and `CodexGatewayOps`: Home binds the generic `VpsOps` (props
  `{ app }`, generated from the app.toml files) since #466 was released, so no binding names them any more.
- The Worker test and `contracts/ops-v1/IMPLEMENTATION.md` no longer mention them.

## After merge

- Main releases Fleet; Home's `NEWSLETTER` and `CODEX_GATEWAY` cards keep reading `VpsOps`.
