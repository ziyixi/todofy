Branch: claude/deps-lockfiles-20261221
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: dependencies

## Done

- Weekly dependency run, the dashboard's "Lock file maintenance": `pnpm-lock.yaml` re-resolved from the catalog, and 29
  transitive packages in `uv.lock` moved. Only versions that had been out for at least three days were taken.
- `@anthropic-ai/sdk` 1.22.0 → 1.23.0 (only Model Router uses it).
- The dependency audit's known list was rewritten: every finding it held is gone with the refresh, and new
  ones without a fixed version yet are recorded, as the upgrade runbook allows.

## Left as it is

- `jupyter-mimetypes` stays at 0.2.0: 0.3.0 requires IPython, which would add eleven packages to a runtime that uses none
  of them.
- Versions younger than three days wait for next Monday: typescript-eslint 8.77, globals 17.15.1, cvxpy 1.10, fastapi
  0.168.4, jax 0.12.2, types-pyyaml, pyarrow 27 and the newest googleapis commit.
- Python 3.15 waits for three packages without a 3.15 build (catboost, osqp and qdldl).

## Verification

- `uv lock --check` and pnpm's frozen install accept both locks; each of Vitest, Vite and esbuild still resolves to one
  version.
- CI: `CI gate`.
