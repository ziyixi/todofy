# Query kit

What every React UI does alike with TanStack Query:

```tsx
import { openPage, useChange, useMutation } from '@ziyixi/query-kit';
```

- **`openPage(<App />)`** shows the app in `#root` with the one QueryClient its queries share, and answers that client. A
  read that fails is asked once more before the page says so. A page with a retry, a stale time or a network mode of
  its own makes its client itself.
- **`useMutation`** takes and returns exactly what TanStack's `useMutation` does, and a mutation always runs the
  options of the latest committed render. TanStack applies a render's options in a passive effect (`useEffect`), so a
  `mutate()` that comes after a commit but before that effect ran (a click right after a query settled, an etag
  arrived or a lookup confirmed a row) ran the previous render's `mutationFn` and callbacks, with the state that render
  saw. Here every function option is read from a ref that a layout effect updates within the commit, before the
  browser can deliver the next event.
- **`useChange(change, done, failed)`** is such a mutation for a change the owner makes: when it went well, everything on
  the page is read anew before `done`.
- **The lint ban.** The `web` preset (`tools/config/eslint.mjs`) refuses `useMutation` imported from
  `@tanstack/react-query`, so no UI, public or private, slips back to TanStack's hook; `src/mutation.ts` is the one
  module that may, by a disable comment the preset's unused-directive check keeps honest.
- **The test** (`test/mutation.test.tsx`) renders outside `act()`, as a browser does: inside `act()` React flushes
  passive effects before the mutation starts and TanStack's own hook would pass. Against TanStack's hook it fails with
  `expected [ 'a then a' ] to deeply equal [ 'b then b' ]`.
- **Linking.** An app lists `"@ziyixi/query-kit": "workspace:*"` in its package.json. TanStack Query is the package's own
  dependency at the catalog version, so it resolves to the app's copy and there is one QueryClient context; Home, Fleet,
  Model Router and Todofy also dedupe `@tanstack/react-query` with React in their Vite config.
