# Offline shell

Opens an app's page from the device, without waiting for the network. There are three parts: a service worker
(`src/worker.ts`), the Vite plugin that writes it to `dist/sw.js` (`@ziyixi/offline-shell/vite`), and the page's half.
An app uses it in one of two ways:

- **[It opens at once](#an-app-that-opens-at-once)** (`@ziyixi/offline-shell/quick`): every owner app. The page and its
  files are on the device. Where its content may be seen by whoever opens the browser, what it showed last is there at
  once too, and the network is asked behind it.
- **[It works without a network](#an-app-that-works-without-a-network)** (`@ziyixi/offline-shell`): 书架 and 练琴. The app
  keeps its own data (IndexedDB, for example) and offers a new version when it suits the owner.

## An app that opens at once

1. Add `"@ziyixi/offline-shell": "workspace:*"` to the web package.json.
2. Add `offlineShell({ waits: false })` to the plugins of vite.config.ts: a new version then takes over by itself.
   `base` may be a path (Links' `/_/`). `network` names every path besides the page that the app's Worker answers a
   visit to itself (Todofy's `/task`): the page would else open in its place. `more` is a plain script of the app that
   its worker runs besides (Tasks' notifications). `...ownerPage(port)` beside the plugins is what every such React page's
   configuration says alike.
3. Put one of these around the transport of every client of the page:

   ```ts
   import { askingAlways, keeping } from '@ziyixi/offline-shell/quick';

   // No answer is ever kept, only the login is renewed.
   const api = createHttpClient(MailHeroUiService, askingAlways(send));
   // The named addresses, without their query, open with the answer they showed last; every other one is always asked.
   const api = createHttpClient(FleetUiService, keeping(send, { only: [/\/(?:fleetStatus|nodes|runs)$/] }));
   ```

   A kept answer shows before the service has checked the login. After a sign-out elsewhere, or on a computer that was
   only borrowed, somebody else could see it for a moment, and without a network for as long as it is kept. So name only
   states, counts and public text, by reading what the answer holds: never a mail, money, a holding, a task, a private
   link, or what the owner wrote, read or watches, and never what an editor starts from. The names given to things of a
   service, such as a key's or a plan's, may be in such a list; a note may not. A new read is not kept until somebody
   names it.

4. Call `startQuick` once, when the page has drawn itself, with what makes it read again:

   ```ts
   startQuick({ queries: client }); // TanStack Query
   startQuick({ redraw: (failed) => render(failed) }); // a page that draws itself anew, an open window in place
   startQuick(); // no answers are kept
   ```

The page never loads itself again under the owner's eyes, except to renew the login, and then it looks as it did before.
What it does (`src/answers.ts`, `src/kept.ts`, `src/quick.ts`, `src/trip.ts`):

- **The first read of an address in a page load is answered with the kept answer** while the service is asked. When what
  came differs, the page reads again and is given what just came, also for its reads that are not kept, so that none is
  asked once more for each kept answer that is replaced. A page that draws itself anew does so once, when all of its
  kept reads are there, and never while a field is in hand or an open window holds typed words. It must keep its height
  while it does (`holdHeight` of [ui-charts](../ui-charts/README.md)), or it jumps to its top.
- **A read that failed is asked for once more** a second after the others are there, and until then the page stays as it
  is, however often it reads: most failures are over by then. What the page had before is not asked for a second time.
  One that fails again does not leave the kept answer standing as if it were current: that query loses its data, so that
  its part of the page says what is wrong, as it does without kept answers. Without a network that waits until there is
  one, so a page opened on a train stays as it was left.
- **What is kept is the answer as it came,** in this browser's cache of this site: 7 days at most, 80 answers. Any change
  the page sends drops all of it. Each build has a cache of its own, since another may read other fields, so a tab that is
  still open on an earlier release takes nothing from the pages of the new one. A time in the address counts
  by its distance from now, so "the last 24 hours" is found again tomorrow, but only when the page opens and not when its
  clock moves on; a whole or half hour is where a day begins, and stays as it is.
- **A login that ran out** is found by the page's own reads, since the page came from the device, or by its look for a
  new release if it has none. It goes to renew it, as a page load did before, also when it was opened out of sight; but
  not while something is typed or the owner has a window open, and one that somebody has seen and left waits until they
  look at it again. It goes at most once a minute; one that nobody has seen yet then tries once more by itself.
  Everything kept is deleted first, since the next login may be another's; a 403 deletes it too. So the service answers
  **401**, not 403, when it is only the login that is missing.
- **Behind the login the page looks as before.** What was kept (at most 1.5 million characters) and how far down the page
  was go along in the tab's own storage, are read once by the page that the login gives, and count for five minutes. That
  page shows them at once and scrolls back as soon as it is long enough, unless the owner does something first. An app
  that goes to the login by itself (书架, 练琴) uses `goToLogin()`, which keeps the place.
- **It comes back to the address it was opened with** while nobody has touched it, so that a wish that an app takes out of
  its address (Tasks' `?add=1`, a page shared to Watch) is carried out all the same.
- **A new release** is looked for at each open and is there at the next one; the open page goes on with the files of its
  own. Chromium lets a new release take over only once the one before has been idle for about half a minute; an open in
  between gets its page from the network.
- **A release that is taken back** to one from before the app had a worker answers `/sw.js` with its page or a 404. A
  browser would keep the worker then, so the page takes it away, with all that is kept, and the next open is the
  network's.

`open_check()` ([tools/bazel/browser](../../tools/bazel/browser/README.md)) holds this in Chromium on an app's built page:
Home's for TanStack Query, 存储's for a page that draws itself anew.

## An app that works without a network

1. Add `"@ziyixi/offline-shell": "workspace:*"` to the web package.json.
2. Add the plugin to vite.config.ts. `index.html` must be the only page, and `base` be `/` for an app with `copies`:

   ```ts
   import { offlineShell } from '@ziyixi/offline-shell/vite';

   plugins: [
     offlineShell({
       // Built files to keep when they are first read, not when the version installs.
       later: [/^\/assets\/dictionary-/],
       // Files an npm package reads at run time: at /pdf-<its version>/wasm/, and always kept later.
       copies: [{ package: 'pdfjs-dist', to: 'pdf', env: 'VITE_PDF_FILES', directories: { wasm: 'wasm' } }],
     }),
   ];
   ```

   Two more options are for an app that keeps some of its service's files by itself: `pageKeeps` takes the beginnings of
   their paths (`/files/`), which the worker then answers from the caches the page filled (`caches.open`), else from the
   network; `network` takes further paths of the service that are never the page, such as an address that starts a
   download.

   The page has the path of a copy, with its last slash, as `import.meta.env.VITE_PDF_FILES`. It changes with the
   package's version, so these files may be cached for good. The development server answers them too.

3. Call `startOffline` once, when the page has drawn itself:

   ```ts
   import { goToLogin, startOffline } from '@ziyixi/offline-shell';

   const shell = startOffline({
     onReady: () => void shell.keepLater(), // it would start offline now; keep the later files too
     onUpdate: () => offer('有新版本', () => shell.apply()), // a newer version waits
   });
   // When the API says the login has run out:
   goToLogin();
   ```

   Where a browser has no service workers it says nothing, and `apply()` only loads the page again.

4. Name the new files in the UI's `<app>/web/dist-rules.js`, or the build's last check refuses them: `also` takes a
   pattern for each path outside `assets/` (the manifest, icons, copies; `sw.js` is known), `inert` one for each absolute
   address in the code that is a name and is never fetched.

## What the app's Worker must do

- answer `/sw.js` as JavaScript with `Cache-Control: no-cache` or `no-store`, and each `/assets/` file and copy under its
  own type;
- allow the worker in its CSP (`script-src 'self'` does), and `manifest-src 'self'` and, for WebAssembly, `script-src
  'self' 'wasm-unsafe-eval'` where the app has them;
- not depend on being asked for the page: a kept page starts without the login being checked, so every byte of data stays
  behind the API's own check;
- go on answering the page of the version before, which stays until the next one has taken over. The page's own data on
  the device must stay readable for it too: right after a login the network's newer page can show once, and the kept one
  again at the next start.

Behind Cloudflare Access, `<link rel="manifest">` needs `crossorigin="use-credentials"`, or the browser asks for it
without the login.

## A file that does not come

In the seconds of a release a page and its files can be of two versions, and the network can lose one. Nothing of the
app then runs, and the tab would stay blank. So a build has the page run a small script of its own first
(`src/again.ts`, `assets/again-….js`, written by the plugin in both ways): when the page's script or styles do not come,
it says so and loads the page again after three seconds, once. A second failure in a row leaves a link to try again,
never a loop; a page that came whole starts the count anew. Only the app's own files count: Cloudflare writes its
statistics script into a page that comes from the network, and `script-src 'self'` refuses it each time. All of
this needs a Worker that answers a missing file under `assets/` with an error and never with the page: `shellAssets` of
[ui-shell](../ui-shell/README.md) does.

## What it does

- **A version is whole or it is not there.** Its name is a digest of every built file. It installs only when the page
  and all of its first files came as a plain 200 of this origin and the page names the scripts of this build; a login
  page, a redirect or a half-published release leaves the version before in place. An install that broke off goes on
  where it stopped.
- **The page starts from the device at once,** network or not. Only an address with `?login` in it goes to the network,
  where Access can renew the login; `startOffline` takes it out of the address afterwards.
- **It is read again behind each start,** one request, for the next start. So what the app's Worker writes into it (Home's
  private apps) and its headers reach a device without a new build, and files that iPadOS cleared come back.
- **Later files** are in one cache that outlives versions. Each is kept when it is first read, or all of them by
  `keepLater()`, which says whether it has them all and does not read again what is there. On a device that has any, a new
  version installs only with all of its own: an update takes away nothing that worked without a network.
- **Left alone:** `/api`, `/upload`, `/files`, `/cdn-cgi`, `/health` (under the page's own path), what the app's
  `network` names, every request but a GET, a request for part of a file, and other origins. They are neither answered
  nor kept. Any other file that no version keeps comes from the network and is not kept.
- **A new version waits,** unless the app said `waits: false`. The page looks for one when it is shown again, at most
  once an hour, and `onUpdate` offers it. `apply()` ends what the running version still reads (`keepLater()` then answers
  false), lets the new one take over and loads the page again, once. Other windows stay on their version, are told as
  well, and still get all of their files; an earlier version is deleted at the first page load after its last window is
  gone.

The same files give the same `sw.js`, byte for byte, so a release that changes nothing is not offered.

`bazel test //packages/offline-shell:check` runs the type check, lint and tests: the worker in a stand-in browser, the
page's half, the kept answers, the way through the login and the first script in jsdom, and the plugin in real Vite
builds.
