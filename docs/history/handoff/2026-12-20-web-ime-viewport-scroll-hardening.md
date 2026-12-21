# Web IME Enter Fixes and Viewport / Scroll CSS Hardening (W1)

Branch: feat/web-ime-viewport-scroll-hardening
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Guarded CJK IME composition Enter (`isComposing` / `keyCode === 229`) in `tasks/web` prerequisite, label, and goal search inputs with unit test coverage.
- Upgraded layout `vh` / `vw` viewport units to dynamic `dvh` / `dvw` across shared UI packages (`ui-kit`, `ui-shell`, `planning-ui`) and web apps (`dashboard`, `tasks`, `mail-hero`, `newsletter-console`, `ui`), and added `overscroll-behavior: contain` / `scrollbar-gutter: stable` to bounded scroll containers.
- Updated `tasks/parity/ui_lock.json` for web-only keyboard/viewport CSS changes.
