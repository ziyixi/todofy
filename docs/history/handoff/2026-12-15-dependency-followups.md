# Finish what the weekly dependency run left: KaTeX 0.19, the class-instance ledger, racy popup reads, api-linter

Branch: claude/project-thread-s8ip8x
Status: merged
Archived: 2026-12-15

## Done

- **KaTeX 0.18.7 → 0.19.1** (website). 0.19 reports a glyph its fonts carry no metrics for through `strict`
  (`symbolNotInFont`), so `strict: "error"` began rejecting input 0.18 rendered in a fallback font. `KATEX_SAFE_OPTIONS`
  now keeps every LaTeX-incompatible input an error and lets only that code render as before, logging nothing.
  `notion-convert.test.ts` pins both sides. The live site's published pages hold no equation (all sitemap pages read
  after the 12-15 content sync), so no current page changes. `@types/katex` is gone: KaTeX ships its own types.
- **`no-unsafe-class-instance-assignment`: 91 frozen findings → 0**, and the four ledgers that only held them
  (Tasks, Links, Storage, Mail Hero) are deleted.
  - 80 were Miniflare's D1 binding: Miniflare names its class from `@cloudflare/workers-types/experimental`, a second
    declaration of the global `D1Database`. The Tasks and Links workerd harnesses type it once, with a reasoned
    disable comment; every test that passes `harness.db` to the store functions is then clean.
  - Tasks' traced D1 is a Proxy of the real binding; Links' unit test uses bindings that fail when read; Storage's
    owner API takes `OwnerDropbox` (the three calls it makes) and its copy buckets name only what they read, so the
    fakes need no casts; Mail Hero's R2 body Proxy keeps the real object's prototype (reasoned disable comment).
- **Racy popup reads** (the pattern #671 fixed): `settledBox` in `tasks/web/test/browser/kit.ts` reads a popup's box
  until two reads agree (kit popups grow in for 120 ms, Base UI popups are visible before they are placed). Used by
  the row menu and date picker, the Colors list (read before it was even shown), the label picker and the goal picker.
  Files open PRs edit (`planning-native`, `refinement`, `tasks` specs; planning-ui `add-step`, `native-planning`,
  `step-editor` tests) were left alone.
- **Renovate:** api-linter joins the googleapis group (it compiles its own googleapis copy, so it moves genproto);
  `docs/dependency-upgrades.md` says so.

## Evidence

- Local Bazel: the four packages' lint and type checks, Storage unit, retention-contract and workerd tests, Links
  ops-status and workerd API tests, Tasks workerd planning and read-budget tests, website lint, types, format,
  `notion-convert` and `article-body` tests pass.
- KaTeX: every character in Latin-1, Greek, the math, arrow and symbol blocks and a CJK sample, bare and under 13 font
  commands, rendered with 0.18.7 and 0.19.1 under `strict: "error"`: the only new rejections are `symbolNotInFont`
  (29 of 7,098), and with the new handler 0.19.1 accepts exactly what 0.18.7 did.

## Not done

- The website e2e still waits a fixed 400 ms for PhotoSwipe's opening animation before measuring the lightbox image.
