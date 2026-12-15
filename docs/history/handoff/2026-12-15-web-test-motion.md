Branch: claude/project-thread-jpto9q
Status: merged
Archived: 2026-12-15

# Take animation races out of the web tests

The three test-stability follow-ups the dependency follow-up branch left (archive
`docs/history/handoff/2026-12-15-dependency-followups.md`, "Not done").

## Done

- **Website lightbox test** (`website/tests/e2e/site.spec.ts`): the three fixed 400 ms waits are gone.
  `expectLightboxOpen` waits until PhotoSwipe shows the slide holders beside the current one, which it does exactly
  when its opening transition ends (it drops pointer, zoom and close input until then); `expectLightboxStill` waits
  until no CSS transition runs in the lightbox (after the zoom). The first open now waits too before its background
  click, which only passed because the accessibility scan took longer than the animation. The 100 ms between the two
  taps of the phone's double tap stays: it is the gesture, not an animation.
- **Tasks browser tests** run with reduced motion (`tasks/web/playwright.config.ts`): Tasks' `styles.css` and the
  tokens turn every animation and transition off, so no test reads a box or clicks while something grows or slides in.
  Base UI still places a popup after it shows, so `settledBox` stays, and `tasks/AGENTS.md` now says a popup's box is
  read only with it. A lint check was not added: 115 `boundingBox()` calls, most on things that never move.
- **Component tests** of Home, Fleet, Todofy and Mail Hero: all 42 `*.test.tsx` targets, 12 runs each.

## Evidence

- Component tests, local Bazel, 4 parallel jobs: the 42 targets × 12 runs, twice (the second without cached
  results) = 1,008 runs, 0 failures. Nothing to fix there.
- Website: the lightbox test 15 times on desktop and 15 on the phone profile with retries off, 30 passed. A probe
  run showed one holder shown when the lightbox first becomes visible and three 350–800 ms later, so the old 400 ms
  often ended before the opening did (CI's two Playwright retries hid that).
- Branch CI: both browser shards ran all 41 Tasks browser tests with reduced motion and the website browser tests;
  `CI gate` green.

## Not done

- No check enforces `settledBox` (see above); the convention lives in `tasks/AGENTS.md`.
