# recall

The owner's browsing record on `recall.ziyixi.science`, to answer two questions years from now: what did I do on day X,
and where did I read that. A Chrome extension records each page's visits with the time it really had the focus, and
a text and viewport snapshot after ten seconds, then about once a minute; it scrubs secrets and uploads to the Worker `recall`, which keeps
every visit in one SQLite Durable Object (`RecallState`) and the snapshot files of a rolling window (seven days by default) in the
private R2 bucket `recall-store`, indexes them for full-text search (Chinese included) and serves a timeline and a
search UI behind Access. A durable copy of everything leaves Cloudflare as plain files
([`recall-archive-v1`](../contracts/recall-archive-v1/README.md)): recall writes them into the owner's own Dropbox app
folder about hourly, and the NAS syncs that folder with its own Dropbox support, so nothing of recall's runs on the
NAS. Every owner step is a click. Chinese UI, mobile first. Design:
[`docs/design.md`](docs/design.md). Rules: [`AGENTS.md`](AGENTS.md).

| Path | What it is |
| --- | --- |
| `extension/` | The Chrome extension (Manifest V3, no runtime dependency): visits and focus, captures, scrub, the outbox and uploads, self-update; built by CI, each new version a GitHub Release `recall-extension-v<version>` ([README](extension/README.md)) |
| `shared/` | The code the extension and the Worker both run: URL normalization and the page ID, the scrubber, the denylist, the bigram segmenter |
| `worker/` | The Worker `recall`: the fetch handler (the three machine routes with their own tokens, then Access and CSRF, the Dropbox callback) and `RecallState` (ingest, storage, search, the change feed, the machine tokens, the archive's writer to Dropbox, the owner API, ops-v1, the alarm) |
| `web/` | The UI (浏览记录 · 查找 · 设置), built by `//recall/web:bundle` and served by the Worker |
| `faults/`, `programs/` | The fault tests, and the part of the owner API that programs call through [`api`](../api/README.md) ([Programs](../tools/programs/README.md)) |
| `deploy/` | The deploy wrapper `deploy-vars.mjs` |
| `wrangler.toml` | The production config (top level = production); `wrangler.test.toml` is for local development and the smoke run |
| `../proto/recall/` | The owner API `recall.ui.v1`, the upload `recall.ingest.v1` and the feed `recall.archive.v1` |

## Use

iPhone/Orion installation and the short owner check: [mobile and multiple devices](docs/mobile.md).
Each install has its own identity and queue; named upload tokens can be stopped independently. All devices use
the same Recall storage and Dropbox archive. The existing shared token remains valid.

- **浏览记录** (`/`): when the owner read, as charts: the hours of this week, the sites read longest, two weeks of days
  by device and the latest pages, then today's timeline. Hovering names a number; a tap opens one window with that
  hour's, day's or site's own chart and the pages in it. ‹ › in an hour's window go to the hours beside it. Back
  retraces those choices (the hours turned with ‹ › count as one) and returns from page detail to the same window. An
  hour of more than 12 pages lists the 12 read longest and links the day for the others; its chart says when it leaves
  sites out. The line above the box says how
  many records still wait for Dropbox. The box on top searches.
- **时间线** (`/day/<date>`): a day at a time (‹ ›, the date, 今天; ← → t): the summary, 24 hour cells shaded by focus
  (a tap jumps to the hour), and the day's sessions by site with what was read there (on a phone the first title), each
  opening to its pages. After a change of local day or five minutes since the last render, returning to a visible overview or diary refreshes the dates and header. An open
  window, active input or unfinished search keeps its place.
- **查找** (`/search`): words and phrases over titles, URLs and the first 32 KiB of each page's latest text. Each result
  says when the page was read last, for how long and how often. The time chart counts each page once, at its
  latest visit. Selecting a column finds all pages visited during that interval, including those revisited later.
  The site chart selects a site. The box carries the chips 时间, 网站, 类型 (读过) and 停留, or the operators `site:`, `after:` (`after:昨天` too), `before:`, `type:read` and `dwell:`
  typed in the box; 相关 · 最新. A single Chinese character is not searchable (the index is of character pairs). Each
  search reads a bounded number of rows, and searches stop for the rest of the UTC day once the day's read budget is
  spent (design §6.3). Archiving files does not clear the search index; its existing size budget still determines
  how far full-text search reaches.
- **页面详情**: snapshots by capture time, with plain text and an optional screenshot. Older content is read from
  Dropbox when opened. The page also shows its visits, and behind ⋯ 打开原网页,
  以后不保存这个网站的内容 and 删除这个页面的记录 (the visits and texts leave recall; the Dropbox archive only grows:
  it gains the deletion's tombstone line and keeps its files, which the owner removes there by hand if they want).
- **设置**: connections (latest per name, folded older installs, historical-record links and empty-test cleanup); 插件口令 (a
  compact list, rename without changing the token, stop, and for the shared token 重新生成 with 24 hours' grace or at once
  after a leak; shown once); 备份到 Dropbox (connect with the App key, the account, the last upload, what waits, failures in
  words, 断开); storage and the day's budgets, with 正文和截图在云端保留 (the retention window: 7 天 to 10 年, 7 天 by
  default, or 永久; how many texts are in Cloudflare and how many only in Dropbox, and why nothing leaves while Dropbox
  is not connected or failing); and the owner's 网站名单: sites recorded by their name alone (their own banks) or without their text (the
  owner's own lists live here, never in this repository). New rules leave earlier history unchanged. The 查找 link on
  a 只记网站 rule finds earlier pages on that host and its subdomains. Remove an individual page from its detail menu,
  or all of them with 删除这个网站的记录 under the rule.

What is never recorded, and what is kept for how long, is in the design's §2 and §2.3: incognito windows, recall's own
pages, visits under one second of focus; sensitive sites (mail, chats, banks, consoles, where API keys are made) and the
owner's site-only list by their site alone; no text of a denylisted page or a page with a password field. Pages and
visits stay in Cloudflare; a text leaves it after the retention window, and only once the Dropbox archive has
confirmed holding every file (never while Dropbox is not connected or failing). The search index stays within its
existing budget, and the archive keeps every snapshot.

## Captures

Each eligible foreground visit is captured after ten seconds and then sampled on the existing minute tick. Empty
text or a temporary failure does not permanently stop later samples. Within the same visit, identical text and a visibly unchanged
screenshot do not create another snapshot; visit times continue to be recorded. Screenshots show one visible
viewport, not an entire page. They use browser-native WebP compression (JPEG when WebP encoding is unavailable) (longest edge 1920 pixels, quality 0.75,
at most 384 KiB) and the existing sensitive-site/password-page exclusions. Text is scrubbed; screenshot pixels are not.

Text and images share the existing document, upload and Dropbox archive. R2 keeps the confirmed archived files of the
retention window; older content is downloaded only when the owner opens a snapshot, without caching it back in R2.
Dropbox disconnection or missing files are shown in the detail. Existing visits and text-only archive records remain
readable.

## Develop and check

From the repository root:

```sh
bazel test //recall:check
bazel build //recall
bazel test //recall/worker:runtime_tests --nocache_test_results
bazel test //recall/worker:smoke_test --nocache_test_results
bazel test //recall/extension:browser_tests
bazel test //tools/rebuild-drill:drill --nocache_test_results
```

`//recall:recall` (the Worker) and `//recall:extension_artifact` are published independently. Package build/test/type/lint
scripts are thin Bazel aliases. The fault tests in `faults/` run the release bundle while R2, Dropbox, Access or Home
fails or is silent. The smoke test runs the real Worker, extension upload code and fake Dropbox on loopback, checks the
archive contract and deletion tombstone, and uses no production browsing data.

For interactive development, follow [workspace setup](../docs/dependencies.md), copy `.dev.vars.example` to ignored
`.dev.vars`, then run `pnpm dev` in `worker/`. It builds the UI with Bazel before starting local Wrangler on
`http://127.0.0.1:8797`. Development uses local bindings and the no-argument proto materializer. Do not delete local
state as a substitute for verifying a schema migration.

## Deploy

The [Deploy workflow](../docs/ci-cd.md) publishes the Worker archive CI built through `deploy/deploy-vars.mjs`. The
wrapper validates build identity and owner inputs. A plain `wrangler deploy` would bypass those inputs.

The extension is published separately as GitHub Release `recall-extension-v<version>`, with Chrome and Orion ZIPs.
Actions promotes the tested files. Installation is an explicit owner operation; see the
[extension README](extension/README.md#mac-install-and-update).

Machine tokens and Dropbox authorization are managed in 设置. Only token digests remain in RecallState, and the
Dropbox refresh token never leaves it. Existing Worker-secret digests remain accepted across deployment; deploying
code does not revoke them. Recall has no operational switch. Home can start the archive's next Dropbox pass at once
through the `Ops` entrypoint (the operation catalog's `archive_sync_now`, at most once a UTC day, only while a change
waits; uploads wait while each pass runs). With the owner's approval it can also stop recording uploads for at most 12
hours (`pause_capture`): uploads are answered as taken and dropped, so what is captured meanwhile is lost for good; an
`until` at or before now ends it early. See [design §9](docs/design.md#9-operations).

### The owner's setup: clicks only

1. **The extension's token.** recall → 设置 → 插件口令 → type a name → **添加口令** → **复制** (shown this once).
2. **The extension.** The agent installs the newest release on the owner's Mac into a fixed folder
   (`npm run install-extension -- --release recall-extension-v<version>` in `extension/`, which installs into
   `~/recall-extension` only a zip whose build provenance `gh attestation verify` confirms). Then Chrome →
   `chrome://extensions` → **开发者模式** on → **加载已解压的扩展程序** → choose that folder; click the extension's icon
   (the puzzle-piece menu → recall) to open its options: the server is already `https://recall.ziyixi.science`; paste
   the token, type the device label, **保存**. Within five minutes of browsing, 设置 → 设备 shows the device's upload.
   Later versions need no click: the agent installs each new release into the same folder and the running extension
   reloads into it within a minute.
3. **The Dropbox app** (once, at dropbox.com/developers/apps): **Create app** → **Scoped access** → **App folder** →
   any name (it becomes the folder `Apps/<name>`) → **Create app**. On its **Permissions** tab tick
   `files.content.write` and `files.content.read` → **Submit**. On its **Settings** tab, under **OAuth 2** →
   **Redirect URIs**, add exactly `https://recall.ziyixi.science/api/dropbox/callback` → **Add**; copy the **App key**
   from the same page (never the App secret: recall needs none).
4. **Connect.** recall → 设置 → 备份到 Dropbox → paste the App key → **连接** → Dropbox asks to allow access to the app's
   folder → **Allow**. Back in 设置 it says 已连接; the first upload follows within a minute (VERSION, state.json, a file
   per day under `changes/`, the texts under `blobs/`), and then about an hour after each new change.
5. **The NAS** (UGREEN UGOS): **Cloud Drives** → add **Dropbox** and sign in with the same account → create a sync task
   from the Dropbox folder `Apps/<name>` to a NAS shared folder (for example `recall-archive`), direction **cloud → NAS**
   (download only), so the NAS never changes the Dropbox copy.

The change feed's export token is optional: only a program reading the feed needs it, and 设置 offers none while the
export routes are off ([design §2.1](docs/design.md#21-authentication)).

### Rebuilding an account

In 设置 → 备份到 Dropbox, connect the original Dropbox app folder. A new Recall store can resume that archive's
`feed_id`. Visits, snapshots and deletion records return first, then the latest text on each page becomes
searchable. Restored text and images open from Dropbox. New uploads keep their place after the earlier records.

The archive contains browsing history only. Check the new account's 网站名单 and retention window before
authorizing extensions again. The restore keeps current settings and credentials. Archive files cannot enroll
a device or restore a revoked token. See [the recovery checks](docs/design.md#73-rebuilding-from-an-archive).

### Emergency stops and rollback

Fastest first: switch the extension off in `chrome://extensions`; 设置 → 插件口令 → ⋯ → 停用 (that token's uploads are refused
within a minute; also for a leaked token, then add a new one). The shared token has 旧口令泄露：立即作废并重新生成 for a leak instead
(a plain 重新生成 keeps the old one for 24 hours); 设置 → 备份到 Dropbox → 断开 (revokes the token at Dropbox; the files stay);
DeletePage, or ForgetPages for a whole 只记网站 site, for something that should not have been kept (the Dropbox copy keeps
its files: delete them there by hand). A code-only revert is the normal rollback. A Worker deletion is not a rollback or a verified restore procedure. Preserve
RecallState, R2 and the archive when recovering code; see the [rebuild boundary](../docs/rebuild-verification.md).
