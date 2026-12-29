# links: design

Personal short links, backed by one Worker and D1. This document describes `links/` and `proto/links/ui/v1`;
section numbers are cited from the code. Deployment hosts come from the public cloud configuration.

## 1. Scope

- One owner, a few hundred links (at most `LINKS_MAX`, 1,000), at no extra cost: one Worker, one D1 database
  and its private backup bucket, no KV, no queue, no cron trigger; one Durable Object whose Alarm runs the daily backup
  ([backup](backup.md)).
- Owner-defined keys and targets. No click analytics, no last-used time, no link shortening for others.
- A launcher (`/_/`) that filters as you type, mobile first, usable as a home-screen bookmark; no
  external resources.

## 2. URLs

| Path | Who | Answer |
| --- | --- | --- |
| `/<key>`, `/<key>/<rest>`, `/<key>%20<rest>` | anyone | the redirect, or the continuation (§4) |
| `/<key>+`, `/<key>+/<rest>` | anyone | the preview page, or the continuation |
| `/` | anyone | `302 /_/` |
| `/robots.txt` | anyone | `Disallow: /` for every agent |
| any other path (no usable key, a reserved key, a rest over 1,024 characters) | anyone | `404` text |
| `/_` | anyone (Access covers it) | `302 /_/` |
| `/_/` | owner | the launcher page |
| `/_/assets/*` | owner (Access at the edge) | the launcher's hashed files, served by the asset layer without the Worker |
| `/_/k/<key>[+][/<rest>]` | owner | the live link's answer (redirect or preview), else the launcher, which offers to create, restore or edit the key |
| `/_/api/v1/...` | owner | `links.ui.v1` (§6) |

Keys: `^[a-z0-9][a-z0-9-]{0,62}$` after ASCII lower-casing (`GH` is `gh`); reserved `_`, `s`, `api`, `v1`, `search`,
`cdn-cgi`, `favicon.ico`, `robots.txt`, `.well-known`. `_` is the one prefix no key can take, so everything of the
owner's lives under `/_/` and the rest of the host stays free for keys. The key ends at the first `/` or encoded space:
a browser's site search (`s.ziyixi.science/%s`) sends `s gh ziyixi/todofy` as `/gh%20ziyixi/todofy`.

Every answer of the Worker is `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`, `Referrer-Policy:
no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` and the strict CSP (`packages/edge-auth`
`withPrivateHeaders`). Redirects are `302` only: a `301` or `308` would be kept by browsers forever and outlive an edit
or a delete.

`wrangler.toml` sends every request to the Worker first except `/_/assets/*` (`run_worker_first = ["/*",
"!/_/assets/*"]`) and sets no `not_found_handling`: with the single-page-application fallback a key path that is not a
file would be answered with the launcher's `index.html` by the asset layer. The launcher's files carry their headers
through `_headers` (`web/_headers`, copied to `web/dist/_headers` by the build). `/_/sw.js`, the service worker that
opens the launcher from the device (`@ziyixi/offline-shell`), goes through the Worker like the page; its path keeps it
from ever answering a short link, and it leaves `/_/k/` to the network.

## 3. Targets and passthrough

A target is an absolute `https:` URL of at most 2,048 characters, without whitespace, control characters, user name or
password, on another host than `PUBLIC_HOST` (no loops). `exact` and `append` targets are stored as the URL parser
writes them; a `template` target holds exactly one `{path}` after its authority and is stored as written.

The path after the key (the "rest") reaches the target by the link's `path_mode`:

- `exact` (the default): none; a request with a rest gets `404` ("takes no path").
- `append`: each segment of the rest, decoded and percent-encoded again, is appended to the target's path; the target's
  query and fragment stay.
- `template`: `{path}` is replaced by the rest, segment by segment when `{path}` is in the path, as one
  percent-encoded value (slashes included) when it is in the query or fragment.

Every destination is built with the URL API, and a rest is refused (`404`) when a segment does not decode, is `.` or
`..`, hides a `/` or `\` in an escape, or holds a control character; the result must keep the origin of the stored
target and stay under 4,096 characters. So `/<key>/@evil.example`, `//evil.example`, `%2F%2Fevil.example` or
`..%2F..` cannot turn a link into an open redirect (`worker/test/targets.test.ts`, `test/runtime/redirect.test.ts`).
The request's query string never passes through.

## 4. Visibility and the redirect path

Each link is `private` (the default) or `public`. `src/resolve.ts`:

1. Parse the path (§2). Not a key: `404`.
2. Read the link: `SELECT target, path_mode, visibility, description, expire_time, delete_time FROM links WHERE key = ?`,
   one primary-key search (the table is `WITHOUT ROWID`). Nothing is written, ever: no click count, no purge.
3. The link is *live* when it exists, is not deleted and has not expired. A live public link is answered for anyone.
   A live private link is answered when the request is the owner's: only a request that carries an Access token (the
   `CF_Authorization` cookie Access sets for the host, or the header) is verified (`packages/edge-auth`, the cached
   keys of the issuer), and any failure (another person, an expired or forged token, keys that cannot be fetched,
   Access not configured) reads as anonymous. An anonymous request never fetches the keys.
4. Anything else, a private key for an anonymous request, an unknown key, a deleted or expired one, gets the same
   `302` to `/_/k/<the same path>`. That answer is built from the request path alone, with the same headers and an
   empty body, after the same one read, so it says nothing about whether a private key exists
   (`redirect.test.ts` compares the answers byte for byte). Behind Access, `/_/k/...` redirects the owner if the link
   resolves by then, or opens the launcher on that key.
5. Nor does its timing. Every request that is not for a live public link asks whether it is the owner's, whether or
   not the key exists: a request with a token (even a forged one) is verified, and on an isolate without the issuer's
   keys that includes fetching them, for an unknown key exactly as for a private one. Were the check made only for a
   live private row, a forged well-formed cookie would make private keys measurably slower than unknown ones
   (`resolve.test.ts` and `access.test.ts` "a forged token on a short link" hold this). A request without a token,
   and any request for a live public link, verifies nothing.

The Worker logs nothing on this path (never a key, a path or a target), and `wrangler.toml` turns invocation logs off,
since they record each request's URL. The spans the runtime makes go to our own trace store alone, which keeps names,
times and statuses and no URL ([traces](../../traces/README.md)); Cloudflare keeps no copy. A D1 failure is a `503` with `Retry-After: 5`, the same for every
key.

## 5. Storage (D1 `links`, `migrations/0001_init.sql`)

- `links` (`WITHOUT ROWID`, key as primary key): target, path_mode, visibility, description, tags (a JSON array),
  expire_time, create_time, update_time, delete_time, purge_time, revision and revision_time (the current revision),
  etag (16 random hex digits, new on every write). The only secondary index is `links_purge (purge_time) WHERE
  purge_time IS NOT NULL`, which costs a write only for deleted rows.
- `link_revisions` (`WITHOUT ROWID`, `(key, revision)`): the content of each change, the last 20 per link.
- `request_log` (`WITHOUT ROWID`, request_id: a UUID4, which the transcoder checks, of 36 characters, which a `CHECK`
  holds): the first response of each mutation sent with a request ID, for 24 hours, with the rpc (`method`) and the resource it named (`name`, `links/<key>`, empty for an
  import). A repeat is answered with that response only when both match; the ID reused for another rpc or link is
  `INVALID_ARGUMENT` (`BAD_REQUEST`) and applies nothing.

Soft delete (AIP-164): a delete sets `delete_time` and `purge_time` (30 days later). Every list and every write batch
first purges what is due: deleted links past their purge time with their revisions, and request IDs older than a day.
No purge runs from the backup's Alarm; a store nobody touches keeps its deleted rows, which no read returns once due.

Every table is backed up daily into the private R2 bucket `links-backups` by the shared job of
`@ziyixi/backup-kit` (`src/backup.ts`): one bounded step per Alarm of the `LinksBackup` object (`src/backup-object.ts`),
gzip NDJSON parts with their SHA-256 in a manifest, the newest 30 backups kept. Home reads the backup's age and failures through the `Ops` entrypoint (`src/ops.ts`), and can
start a manual backup there (the ops.catalog.v1 operation `backup_now`, `src/ops-catalog.ts`), kept beside the 30. What
is copied and how the database restores itself are described in [backup](backup.md).
The owner and program APIs call `checkRestored` after their existing authorization checks. While an empty database
waits for its backup or carries the restore marker, the API answers `RESTORE_RUNNING`. Redirects still use one read.

D1 has no interactive transactions, so each write is one batch built from what the request read: every `UPDATE` is
conditional on the etag it read, every derived row (the revision, the request log entry) is inserted only where the
link now carries the new etag, and a lost race reads again and answers what it finds (`src/store.ts`). D1 writes per
action, measured with `meta.rows_written` (`test/runtime/budget.test.ts`): a create 2 rows (3 with a request ID), an
edit 2, a delete 2 (the purge index), a list with nothing due 0, an import 2 per new link.

## 6. The owner API (`links.ui.v1`)

`proto/links/ui/v1` (`link.proto`, `errors.proto`, `links_ui_service.proto`), AIP-style, served by the shared transcoder
(`proto/ts/http-transcoder.ts`) under `/_/api/v1/` and called by the launcher through the shared client; errors are
`google.rpc.Status` with the reasons of `links.ui.v1.ErrorReason` and `common.errors.v1.CommonReason` and a restore's
`RESTORE_RUNNING` (`common.backup.v1`), in the domain `s.ziyixi.science`. The resource is `links/{link}`:

| rpc | HTTP | Notes |
| --- | --- | --- |
| GetLink | `GET /_/api/v1/{name=links/*}` | deleted links too until purged |
| ListLinks | `GET /_/api/v1/links` | key order, `page_size` (100), AIP-158 tokens bound to `filter` and `show_deleted`, AIP-160 literals over key, description, target and tags |
| CreateLink | `POST /_/api/v1/links?link_id=` | `LINK_EXISTS` (with the link as a detail) for a live or not yet purged deleted key, `LINKS_FULL` |
| UpdateLink | `PATCH /_/api/v1/{link.name=links/*}` | AIP-134 `update_mask`; the link's `etag` (AIP-154) as a precondition when sent; a new revision |
| DeleteLink | `DELETE /_/api/v1/{name=links/*}` | soft; answers the deleted link; `NOT_FOUND` (404, the link as a detail) when it is deleted already (AIP-164) |
| UndeleteLink | `POST ...:undelete` | `NOT_DELETED`, `ALREADY_EXISTS` (409), for a live link (AIP-164) |
| ListLinkRevisions | `GET ...:listRevisions` | newest first |
| RollbackLink | `POST ...:rollback` | a kept revision's content as a new revision; the link's `etag` (AIP-154) as a precondition when sent |
| ImportLinks | `POST /_/api/v1/links:import` | JSON Lines, at most 100 links and 65,536 characters; every bad line is reported, the rest is written in one batch |
| ExportLinks | `GET /_/api/v1/links:export` | JSON Lines of the live links, 250 per page |

Every mutation takes an AIP-155 `request_id`; a repeat within 24 hours answers the first response and writes nothing,
and the same ID sent with another rpc or for another link is refused (`BAD_REQUEST`), never answered with another
call's response.
The launcher's undo is the API's own: DeleteLink after a create, RollbackLink to the previous revision after an edit,
UndeleteLink after a delete, each with the etag of the change it undoes, so an undo never reverts a later change made
in another tab or on the phone (`ETAG_MISMATCH`, and the launcher shows the current link).
Programs with a key call the same API through the private entrypoint `LinksApi` (`links-api.ts`), whose binding is the
credential ([api](../../api/README.md)).
Value rules the IDL cannot express are in `worker/src/limits.ts` (which the launcher
imports) and in each field's comment.

## 7. Authentication

`packages/edge-auth` with the dashboard's parameters (SPEC §5.4): Access JWT (RS256, the issuer's keys cached 10
minutes), the owner and aliases matched case-insensitively. Under `/_/` every request must be the owner; every method
but GET also needs the exact configured same-origin `Origin`, fixed `X-CSRF-Token: 1` and JSON media type,
checked by the transcoder's `authorize` hook before the body is read. No CSRF secret or cookie is required.

The Access application is path-scoped: `s.ziyixi.science/_/*` plus the exact `s.ziyixi.science/_`, the
owner's identities only, a 7-day session. Short links are outside it; the Worker reads the Access cookie there itself
(§4). The Worker verifies the JWT on `/_/` too, so a missing or misconfigured Access application never opens the owner
API.

Local development: `DEV_AUTH_BYPASS=true` signs the owner in over loopback http (never through Cloudflare's edge);
on a short link only a request that carries a token is checked, so `curl` without a cookie is anonymous and with any
`CF_Authorization` cookie the owner.

## 8. Cost of a request

The redirect performs one indexed D1 read and zero writes. Owner list/export/import paths stay paged and bounded.
A redirect waits 5 s for D1, the owner API and programs 15 s for each statement or batch; then they answer 503
(`UNAVAILABLE`), and a change is repeated with its `request_id`.
The real workerd CPU suite (`cpu.test.ts`) measures first and warm requests, including JWT verification, against the
bounds committed in it.

The Worker's and the launcher's sizes are held to the guards every app shares (`tools/bundle-size/bundle-size.mjs`).
`bazel test //links:check` runs these checks with the unit, runtime, fault, UI and deployment tests;
`bazel build //links` produces the compiled Worker, launcher, configuration and migrations in one archive.

## 9. Tests

- `worker/test/*.test.ts` (Node): keys and paths, targets and every passthrough mode with open-redirect attempts, the
  wire form of a link (the export's hand-written JSON equals the codec's), the preview page's escaping, and the
  redirect read against a recording D1 (one `SELECT ... WHERE key = ?` through `first()`, nothing else).
- `worker/test/runtime/*.test.ts` (workerd, real D1, `harness.ts`): `redirect` (headers, visibility, the byte-identical
  enumeration answer, passthrough, previews, no SPA fallback, no write and no log), `access` (RS256 tokens of a synthetic
  issuer, the cookie on short links, keys unavailable), `api` (the whole owner API and the schema), `budget` (rows written
  per action), `backup` (real D1 and R2: every table and column, and the first backup, run by the Alarm once Home asked
  for the status, restored and compared row for row),
  `ops-catalog` (backup_now through the real entrypoint, its job run by the Alarm to its end, and refusals) and `cpu`.
  The job's own tests are `packages/backup-kit/test`, and its fault tests `tools/backup/testing`.
- `worker/test/ops-status.test.ts`: the Ops answers, byte for byte the contract fixtures `OpsStatus/links-ok.json` and
  `OpsStatus/links-degraded.json`.
- `worker/test/ops-catalog.test.ts`: `app.toml`'s `[[operations]]` against the code's operation table and capability.
- `//tools/rebuild-drill:drill` recreates an account from synthetic Dropbox copies and tests the first writes.
- `faults/links.fault.test.ts`: the release bundle while D1, R2, Storage, Access or Home fails.
- `web/src/*.test.ts` (jsdom): the launcher's logic, the transport (the CSRF header, retries), the page against a fake API
  served by the same shared transcoder, and the no-external-request rules.
- `deploy/test/*.test.mjs`: the committed config (assets, observability, the one Custom Domain, the real D1 id and
  AUD) and the deploy wrapper (it still refuses a real deploy with an all-zeros id or AUD).
- `.github/scripts/test_release_probes.py` runs the publication probes against a stubbed `curl` (`AccessProbe`,
  `LinksWorkerProbe`, `RefusalChecks`).

All data is synthetic.

## 10. The launcher

One screen (`web/src/view.ts`): a sticky search box (focused on load, `/` focuses it), the list ranked as you type
(exact key, key prefix, key substring, then description, target and tags), Enter opens the best match with the typed
rest (`gh ziyixi/todofy` opens `/gh/ziyixi/todofy`), arrow keys move the selection, which stays in sight. Each row: the
key, public or private, expired or deleted, the description and target; 复制 (the short URL), 编辑, 删除 or 恢复. A key
that does not exist is offered as 新建. Enter on a key that nothing in the list matches opens it all the same: the list
may be on its way, have failed, or be older than the link, and the server sends a key that is free or deleted back to
`/_/k/<key>`, whose form gives the reason first, right under its title (还不存在, 已过期, 已删除 with 恢复它). A list that
could not be read says so with 重试; 还没有短链接 stands only for a list that came back empty.

Every change shows a toast with 撤销. So does a form that is closed, or replaced by another, with something typed in it:
撤销 brings it back as it was, and 新建 over a filled new form only goes back to that form. Before the page itself goes
(Enter in the search box, a closed tab) the browser asks while a form holds something typed (Safari on an iPhone does
not). A save answered after its form was closed leaves the form that is open then alone; one that failed says so and
offers its form back (重新打开). A `{path}` that does not fit
the chosen 路径 is refused in the form with its own words. An edit of a link that changed meanwhile (`ETAG_MISMATCH`)
keeps the fields typed in, takes the others from the current link and names those changed in both; one of a link deleted
meanwhile offers 恢复它 and goes on. After an edit the page is back at the link's row.

显示已删除 lists deleted links for restoring. 导出 downloads every page of ExportLinks as one `.jsonl` file; 导入 sends a
file in requests of at most 100 lines and says beside its button that it runs, then what came in and which lines of the
file were skipped and why, until that is closed. When a request fails it says at which line it stopped, and the list
shows what went in before. The page's text is Chinese; the short-link side's own pages (preview, refusals) are English.

## 11. Publication and recovery

The root [CI/CD](../../docs/ci-cd.md) workflow checks the affected targets, publishes the exact compiled artifact
of the green run with main's code tree, applies declared migrations and verifies provider identity, redirects and Access paths.
[Infrastructure](../../infra/README.md) owns Access and storage existence; Wrangler owns the Worker/domain.

A failed upload, live provider identity and authenticated owner behavior are separate observations. Keep recovery
on the verified release path. Database recovery uses [backup and restore](backup.md); source rollback alone does
not restore deleted data or change a persistent resource identity.
