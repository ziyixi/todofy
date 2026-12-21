# UI Kit Dialog & Popover Motion and Progressive Top Layer (W2)

Branch: feat/ui-kit-motion-top-layer
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Added pure CSS `@starting-style` and `transition-behavior: allow-discrete` enter/exit transitions for `.pc-dialog`, `.pc-dialog::backdrop`, and `.pc-pop` in `@ziyixi/ui-kit/src/kit.css` (respecting `prefers-reduced-motion` via `--pc-motion`).
- Added progressive Top Layer promotion (`popover="manual"` + `showPopover`/`hidePopover` feature detection) to `@ziyixi/ui-kit` `Popover.tsx` and `@ziyixi/ui-dom` `popover.ts`, preserving React/DOM close-reason control, nested `<dialog>` Escape isolation, point-rect positioning, and jsdom fallback.
- Added unit tests and updated `tasks/parity/ui_lock.json` for `kit`.
