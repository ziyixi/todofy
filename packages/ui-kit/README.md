# UI kit

The Personal Cloud component library: the buttons, choices, fields, menus, dialogs, toasts and labels every owner UI
draws, once. It is the web half of one design language; the Mac app's own controls (`tasks/mac`, its `Views/Kit`) are
the other half and draw the same shapes with the same numbers. Colours, type, space and shape come only from
[`@ziyixi/ui-tokens`](../ui-tokens/README.md).

```ts
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-kit/kit.css';
import { Button, KitProvider, Select, useKit } from '@ziyixi/ui-kit';
```

- **`src/kit.css`** is the contract: every component as `.pc-*` classes with variants in data attributes
  (`data-kind`, `data-size`, `data-tone`, `data-shape`). It needs no framework, so a plain-TS app or a page a Worker
  writes uses the same markup. Every rule is scoped to a kit class; the kit never restyles an app's own elements.
- **React components** (`src/*.tsx`, exported from `src/index.ts`) write that markup and add the behaviour: keyboard
  use, focus, names for assistive technology, floating placement. `KitProvider` holds the page's toasts and its
  confirmation dialog (`useKit().toast(...)`, `await useKit().confirm(...)`).
- **Language.** The kit's own words (取消, 确定, the calendar's month and weekday names, the colon in a select's
  name) are Chinese unless the page says otherwise: `<KitProvider language="en">` for an English app such as Tasks.
  A package another app embeds (planning-ui) wraps its controls in `<KitLanguageScope language="en">` so it speaks
  its own language whichever provider sits above it.
- **`@ziyixi/ui-kit/plain`** is the kit without React: where a panel floats (`place`), the kit's words in each
  language (`KIT_WORDS`), calendar days (`dayOf`, `monthDays`, `stepDay`, `dayWords`), list keys (`moveIndex`,
  `typeahead`), whether a Tab leaves a panel (`tabLeaves`), a press on a dialog's scrim (`onScrimPress`), the browser's
  Back that closes a window before it leaves the page (`closeOnBack`), how long a toast stays (`TOAST_MS`,
  `TOAST_ACTION_MS`), `withViewTransition` (below) and the icon strokes. The React components and `@ziyixi/ui-dom`'s
  builders both draw from it, so a select or a date panel behaves and reads alike in the React and the framework-free
  interfaces. React is an optional peer, so a plain-DOM app installs the kit without it.
- **`withViewTransition(update, flush?)`** runs a page change inside the browser's view transition, and plainly where the
  browser has none or the reader prefers reduced motion. React apps pass `flushSync` as `flush`.
- **`@ziyixi/ui-kit/testing`** (tests only): `stubApi(answers, seen)` is a `fetch` that answers a page's API calls;
  `chooseOption(user, trigger, option)` opens a `Select` and picks an
  option by its text, and `chooseDay(user, trigger, 'YYYY-MM-DD')` picks a day in a `DateField`, the way the owner
  does. `showDialogs()` in a test setup file opens modal dialogs in jsdom, which has no top layer, and
  `stubPopoverApi()` counts the popovers a test shows and hides there.
- **`components.toml`** lists each component once: its class, its React exports, its `@ziyixi/ui-dom` builder and its
  Mac counterpart. The component library site has one page per entry. `test/registry.test.ts` keeps the list, the
  stylesheet and the exports in step, and checks that kit.css uses only declared tokens.

## Rules

- No browser-native pop-ups: a choice from a list is `Select`, never `<select>`; yes/no before a destructive step is
  `confirm`, never `window.confirm`. Native inputs stay underneath where they carry meaning (the check box's real
  `<input>`, a text box), drawn by the kit.
- One primary button per view. Destructive actions are red and, when they can be undone, happen at once with a
  撤销 toast instead of a question.
- Floating layers (menus, selects, date panels, dialogs, toasts) are frosted glass: `--pc-glass` over a blurred page,
  `--pc-shadow-pop`. Cards are paper with a hairline and never nest.
- Controls are 30 px high (26 small) and fields 32 px with a pointer; on a touch screen the tokens make them 40 px
  (34 small). The small ones (a segment, a pill, a pager's arrows, a tag's ×, a check box, a switch) keep their size
  there and take a press from an unseen place around them, as high as a button or a small one, where no neighbour
  stands.
- Status is said in words; colour only reinforces it.
- Tasks draws its pages with these controls and the Mac app with `Views/Kit`; rule TASKS-UI-PARITY keeps the two
  as one screen (`kit` in `tasks/parity/ui.toml`). A change here fails that check until the Mac follows, or until
  `python3 tasks/parity/check_ui.py --write-lock --screen kit --why '…'` records why it is web-only.
- Rule UI-KIT (`tools/web-controls`) refuses the browser's own select boxes, date and time inputs, check boxes, radio
  buttons and `window.confirm`/`alert`/`prompt` in every app's interface (its ledger of old uses is empty), and every
  Mac name in `components.toml` must be declared in a Swift source.

## Adding a component

Add its classes to `kit.css`, its React component to `src/` and `index.ts`, an entry to `components.toml` (with the
Mac type if the Mac app has one) and its tests. The registry test fails until all of them agree. A plain-DOM builder
goes in `@ziyixi/ui-dom` and its name in the entry's `dom`; ui-dom's tests check the name is exported. Logic both
sides need (placement, keys, days, words) lives in a React-free file exported from `src/plain.ts`.

A kit part that has a fixed size or layout sets it fully (its `display`, `min-height`, `padding`): the framework-free
apps keep page-wide `button` and `input` rules, and those must not stretch a calendar day or a check box.

Run `bazel test //packages/ui-kit:check` for the type check, lint and tests.
