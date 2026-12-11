# Dependency minor and patch batch (npm and Python)

Branch: claude/project-thread-6hrg77
Status: merged
Archived: 2026-12-11

## Done

- npm catalog (pnpm-workspace.yaml), every bump within its major:
  `@testing-library/jest-dom` 6.10.0 → 7.0.0 (6.10.0 is deprecated on npm as a mis-numbered breaking release; 7.0.0
  is the same code), `@base-ui/react` 1.9.0, `@cfworker/json-schema` 4.1.8,
  `@cloudflare/puppeteer` 1.4.0, `@notionhq/client` 5.35.0, `@tanstack/react-query` 5.108.7,
  `@testing-library/user-event` 14.6.15, `@types/chrome` 0.3.10, `@types/react` 19.3.3, `@vitejs/plugin-react`
  6.3.1, `chrono-node` 2.10.3, `fake-indexeddb` 6.2.9, `jose` 6.3.1, `lucide-react` 1.89.0, `parse5` 8.1.1, `react`
  and `react-dom` 19.3.1, `react-router` 7.18.7, `sharp` 0.35.6, `shiki` 4.6.1, `standardwebhooks` 1.4.2, `zod`
  4.6.7.
- `@base-ui/react` 1.9.0 prefers a popup's own `aria-label` over its trigger's label, so the Tasks row's More menu
  is now named by its popup ("Actions for …", the same name as the right-click menu); its browser test follows.
- Python constraints (root pyproject.toml, uv.lock): httpx 0.29.0, pytest 9.2.0, pytest-asyncio 1.5.0, PyYAML
  6.0.4, types-PyYAML 6.0.12.20261206, build setuptools 84.2.1.
- Each npm bump was locked on its own and kept only if the lockfile kept the exact Vitest variant that
  MODULE.bazel's `public_hoist_packages` names (jest-dom's hidden Vitest peer) and added no new esbuild,
  `@types/node` or OpenTelemetry peer variants. Versions newer than pnpm's minimum release age were stepped back
  (`lucide-react` 1.89.0, not 1.90.0) instead of adding exclusions.
- Checks outside Bazel: `tsc --noEmit` over every TypeScript package shows the same errors as main (only files
  Bazel generates are missing); vitest planning-ui 348, Tasks web 154, Home web 318, Router worker 245 passed.

## Left for their own changes

- `@axe-core/playwright` stays 4.13.0: axe-core 4.14 reports `label-content-name-mismatch` (WCAG 2.5.3, link text
  missing from its accessible name) on the private Quant console's run and version links
  (`span[data-kind="run"|"version"] > a`), which fails its browser accessibility test. Fix those labels in the private
  app first, then take 4.14.
- Held back here: vite, vitest, `@types/node`, `@noble/hashes` and esbuild (they change the hoisted Vitest key),
  `@modelcontextprotocol/server` 2.5.0 (adds peer variants), the wrangler set, ESLint/typescript-eslint/Prettier,
  Ruff and mypy (frozen lint baselines), workers-py 1.17.10 (pulls a uv wheel into the lock), numpy, pandas,
  pyarrow, FastAPI and uvicorn (shared with the private application).
- Majors: Anthropic SDK 1.x, jsdom 31, postal-mime 4, react-router 8, katex 0.19, kubernetes 37, pandas 3,
  pillow 13, cryptography 51, ESLint 10 (blocked by plugin peers), TypeScript 7 (blocked by typescript-eslint).
