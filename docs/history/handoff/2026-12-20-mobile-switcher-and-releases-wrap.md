# Fix Mobile App Switcher Navigation and Home Releases Timeline Overflow

Branch: fix/mobile-switcher-and-releases-wrap
Status: merged
Updated: 2026-12-20
Archived: 2026-12-20

## Summary

- Fixed `@ziyixi/ui-shell` app switcher (`packages/ui-shell/src/switcher.ts`) `focusout` handler to ignore `event.relatedTarget === null` (matching `@ziyixi/ui-kit` `Popover` and `@ziyixi/ui-dom` `popover`), preventing mobile/Safari touch taps on switcher links from hiding the menu before link navigation fires.
- Allowed long timeline pills in Home's `.rows-timeline` (`dashboard/web/src/styles/base.css`) to wrap cleanly (`white-space: normal; min-width: 0; max-width: 100%; overflow-wrap: anywhere`) so `#/releases` no longer overflows horizontally on 390px viewports.
- Added unit tests in `packages/ui-shell/test/switcher.test.ts` and `dashboard/web/src/styles/layout.test.ts`.
