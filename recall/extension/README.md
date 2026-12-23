# recall browser extension

Records each page's visits with its actual focus time, and a text/viewport snapshot after ten seconds, then on the
minute tick while focused. Unchanged snapshots in the same visit are skipped; empty text or a failed capture can be
retried on the next tick. Text is scrubbed and sensitive/password pages, frames inside them included, are excluded
before screenshots. Uploads go to the Worker `recall` ([design §3](../docs/design.md#3-the-extension)). Manifest V3, no
runtime dependency, no remote code, never in incognito. Extension ID `kpehdcbafdhgghclgaeigokjoceemfhj` (from the
public key in `src/manifest.json`; the private half was never kept).

| File | What |
| --- | --- |
| `src/sw.ts` | The service worker: every listener at the top level, focus/capture queue, independent settings writes, the one-minute `tick` |
| `src/browser.ts`, `src/probe-script.ts` | Orion/iOS top-frame identity and visibility, MV2 file injection |
| `src/focus.ts`, `src/visits.ts` | The focus state machine and visits (§3.2, §3.3) |
| `src/capture.ts`, `src/capture-script.ts`, `src/page-text.ts`, `src/screenshot.ts` | Captures, the script injected into one document, and the image with its preview (§3.4) |
| `src/page.ts` | What is recorded of a URL and title, through `../shared/` (§3.5-§3.7) |
| `src/db.ts`, `src/store.ts` | The IndexedDB (open visits, outbox, token) and the chrome.storage records |
| `src/upload.ts` | Batches, gzip, every answer (an `unsupported_item` held for a newer recall, not lost), the heartbeat, the badge (§3.8, §3.9) |
| `src/update.ts` | The self-update check through `BUILD` (§3.10) |
| `src/options.*`, `src/options-view.ts`, `src/settings.ts` | The options page: server, token, device label, the upload's state |
| `src/diagnostic.ts` | The phone's one-time capture check ([mobile](../docs/mobile.md#手机采集诊断)) |
| `scripts/build.mjs`, `scripts/install.mjs` | Bazel build action, explicit `npm run install-extension` operator |

The uploads are `recall.ingest.v1` wire JSON, typed by the generated `ingest_wire.ts` (types only, nothing in the
bundle); `test/contract.test.ts` reads what the extension builds with the generated strict codec, as the Worker does.

## Builds: GitHub Releases

Every version is kept on GitHub. A push to `main` that changes `extension/` or `../shared/` publishes the build CI
tested as the Release `recall-extension-v<version>` (the repository's Releases page): its zip
`recall-extension-v<version>.zip`, and the commit and the CI run in its notes. Before it publishes, the job attests
both zips' build provenance (`actions/attest-build-provenance`), which `install-extension --release` verifies. A version is published once (CI skips a
tag that exists) and CI never deletes one. A build whose files match the latest release's, apart from the version and
commit stamped into `manifest.json`, publishes nothing, so a dependency-only change does not ship an empty version. Nothing personal is in a build: recall's host is public and the token
is pasted into the installed extension, so a download cannot write to recall. A CI run that builds the extension, on a
branch too, keeps it as the artifact `recall-extensions-<sha>` for 7 days; the release job publishes that artifact, so a
release holds exactly the files CI tested.

## iPhone: Orion

The same CI build also produces `recall-orion-v<version>.zip`. The agent on the Mac downloads and verifies it with
`npm run install-extension -- --release recall-extension-v<version> --orion-out <folder>` and hands the verified ZIP to
the owner (AirDrop or iCloud Drive into Files); then Orion → **••• → Extensions → + → file-based extension**, and
select the ZIP. In Recall's web settings, add a separate
plugin token named `iPhone`; paste it into the extension's settings and save. The default device label is
`iPhone · Orion`. Keep the Mac's existing token. Saving settings is independent of page capture and upload;
an unconfirmed save shows its pending step after twelve seconds and keeps the pasted token.

The Orion package uses the same capture/queue code with a nonpersistent MV2 background script. A dynamically
injected top-frame probe answers fresh visibility/text through callback-based `tabs.sendMessage`, without
using its file-injection completion value. Reinjection replaces its listener and preserves the document identity. It reports `visibilitychange` / `pagehide` / `pageshow`.
The installed current-build listener is reused on subsequent events; new documents or older scripts are installed
once, so an unanswered injection completion does not delay every focus event. Only a visible foreground document records focus; no missing desktop API is treated as proof of activity.
The browser can suspend the extension while another app is open or the phone is locked. Returning resumes the
existing queue; phone batches flush within a minute while active. This does not record activity in other apps.

Screenshots use native WebP where supported, otherwise verified native JPEG, with the same size and deduplication
limits. Settings show the latest sampling outcome, screenshot format/failure, activity check, and queued uploads. A successful connection may only be an empty heartbeat; it does not prove a page was recorded. iOS capture
support still needs the owner's one-time device check; tests over a fake browser do not prove Orion behavior.
The [local WebKit check](../docs/mobile.md#本地验证) runs the built settings/background/probe scripts with native IndexedDB, JPEG and gzip,
callback-only MV2 fixtures, discarded injection completion values and automatic minute alarms before phone acceptance. It checks the synthetic consumer
receives actual text and one visit without duplicate snapshots; no production upload is made. To update the phone, install the newer Orion ZIP; there is
no unpacked-folder self-update on iOS.

## Mac: install and update

Installing is the agent's part, on the owner's Mac (from `recall/extension`):

```sh
gh release list --repo ziyixi/todofy --limit 5     # the newest recall-extension-v<version>
npm run install-extension -- --release recall-extension-v<version>
```

`--release` downloads the release's zip into a new temporary folder and runs `gh attestation verify` on it (this
repository, signed by `.github/workflows/ci.yml` from `refs/heads/main`, on a GitHub-hosted runner); a zip that fails
is not installed. A release published before the job attested its zips cannot be installed this way; install the
next one.

For development only, explicitly build and install locally:

```sh
bazel build //recall/extension:extension_artifact
cd recall/extension
npm run install-extension -- --dev  # uses the Bazel desktop output; this changes the installed extension
```

The output is `bazel-bin/recall/extension/dist/`, containing desktop/Orion folders and ZIPs. Plain local builds use
a stable development identity; the release build stamps the selected source SHA. Do not run installation merely
to verify a build. [Workspace setup](../../docs/dependencies.md) describes the pinned Bazel prerequisite.

`install-extension --dev` also takes a build folder or zip, such as the `recall-extension-<short sha>.zip` inside the CI
artifact, unverified; it needs no dependency installation beyond `gh` for `--release`. It unpacks beside the target, checks the files, the
version and the key, swaps the folders with two renames (the old one becomes `~/recall-extension.prev`) and writes
`BUILD` last. The running extension reloads into the new build on its next tick, so an update needs nothing from the
owner. Keep the folder outside Google Drive (a cloud-only file there would fail to load) and in the same place, so
Chrome finds it again after an update.

The owner's part, clicks only and once, after the first install:

1. Chrome → `chrome://extensions` → turn on **开发者模式** (Developer mode) → **加载已解压的扩展程序** (Load unpacked) →
   choose the folder (`~/recall-extension`; `⌘⇧G` types a path in the picker).
2. recall → 设置 → **插件口令** → type a name → **添加口令**, then **复制** (the token is shown this once).
3. Click the extension's icon (Chrome's puzzle-piece menu → recall): its options page opens. The server is already
   `https://recall.ziyixi.science`; paste the token, set the device label (`MacBook · 工作`), **保存**.

## Checks

From the workspace root:

```sh
bazel test //recall/extension:check
bazel test //recall/extension:browser_tests
```

Package lint/type/unit/build/browser scripts delegate to those Bazel targets. The builder resolves native
esbuild from its Bazel tool runfiles so it can run on a Mac even when the target platform is Linux.
The browser check uses a pinned
WebKit archive and its own temporary profile; it does not change an installed Chrome or phone extension.

The tests run in Node over a hand-written fake of the `chrome.*` APIs and a fake clock (`test/fake-chrome.ts`) and
fake-indexeddb, all with synthetic pages and tokens. `test/smoke-upload.ts` is the extension's part of recall's smoke
run (`../worker/test/smoke/smoke.mts`, `npm run test:smoke` in `worker/`): the same code under the same fake records a
short session and uploads it to a real `wrangler dev`, the only real thing being the network.

Screenshot deduplication compares a 32×32 preview with the last saved image. With unchanged text, fewer than 8% of pixels changing by 24 RGB levels is ignored, so a small clock or cursor does not produce a new snapshot every minute. Text changes are still saved.
