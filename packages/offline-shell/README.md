# Offline shell

Lets an app's page start and work without a network. It keeps the page and its built files on the device; the app's own
data is the app's business (IndexedDB, for example). There are three parts: a service worker (`src/worker.ts`), the Vite
plugin that writes it to `dist/sw.js` (`@ziyixi/offline-shell/vite`), and the page's half (`@ziyixi/offline-shell`).

## Use it in an app

1. Add `"@ziyixi/offline-shell": "workspace:*"` to the web package.json and `@ziyixi/offline-shell` to `npm` of its
   `web_package`.
2. Add the plugin to vite.config.ts. `base` must be `/`, and `index.html` the only page:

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
   import { loginAddress, startOffline } from '@ziyixi/offline-shell';

   const shell = startOffline({
     onReady: () => void shell.keepLater(), // it would start offline now; keep the later files too
     onUpdate: () => offer('有新版本', () => shell.apply()), // a newer version waits
   });
   // When the API says the login has run out:
   location.assign(loginAddress());
   ```

   Where a browser has no service workers it says nothing, and `apply()` only loads the page again.

4. Name the new files in the UI's `<app>/web/dist-rules.js`, or the build's last check refuses them: `also` takes a
   pattern for each path outside `assets/` (`sw.js`, the manifest, icons, copies), `inert` one for each absolute address
   in the code that is a name and is never fetched.

The app's Worker must

- answer `/sw.js` as JavaScript with `Cache-Control: no-cache`, and each `/assets/` file and copy under its own type;
- allow in its CSP `worker-src 'self'`, `manifest-src 'self'` and, for WebAssembly, `script-src 'self' 'wasm-unsafe-eval'`;
- not depend on being asked for the page: a kept page starts without the login being checked, so every byte of data stays
  behind the API's own check;
- go on answering the page of the version before, which stays until the next one has taken over. The page's own data on
  the device must stay readable for it too: right after a login the network's newer page can show once, and the kept one
  again at the next start.

Behind Cloudflare Access, `<link rel="manifest">` needs `crossorigin="use-credentials"`, or the browser asks for it
without the login.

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
- **Left alone:** `/api`, `/upload`, `/files`, `/cdn-cgi`, `/health`, what the app's `network` names, every request but
  a GET, a request for part of a file, and other origins. They are neither answered nor kept. Any other file that no
  version keeps comes from the network and is not kept.
- **A new version waits.** The page looks for one when it is shown again, at most once an hour, and `onUpdate` offers it.
  `apply()` ends what the running version still reads (`keepLater()` then answers false), lets the new one take over and
  loads the page again, once. Other windows stay on their version, are told as well, and still get all of their files; an
  earlier version is deleted at the first page load after its last window is gone.

The same files give the same `sw.js`, byte for byte, so a release that changes nothing is not offered.

`bazel test //packages/offline-shell:check` runs the type check, lint and tests: the worker in a stand-in browser, the
page's half in jsdom, and the plugin in real Vite builds.
