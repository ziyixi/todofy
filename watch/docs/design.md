# The watch app: design

The owner's web watches: a page, a feed or a JSON API checked on a schedule, a deterministic pipeline that decides
whether a difference meets an ordinary watch rule, and saved evidence for the assistant to judge against a Work goal.
One Worker `watch`, one SQLite Durable Object `WatchState`, a private evidence R2 bucket and a Chinese mobile-first
UI. Production bindings are declared in `wrangler.toml`, the limits in `worker/src/limits.ts`.

## 1. Scope

- One owner, at most 50 watches (`WATCHES_MAX`), checked every 6 hours by default (1 hour to 7 days).
- Pages that render on the server, RSS/Atom/JSON feeds, JSON APIs and data embedded in pages (JSON-LD, Next.js).
  Pages that need JavaScript or screenshots use the metered browser renderer (§4).
- The ordinary AI judge is disabled. 自动化 tells the owner of confirmed changes and broken pages (§7); private Work monitoring instead exposes evidence for the assistant to judge. Ops reports counts
  and codes to Home.
- Never: logging a watched URL, page text or a diff; fetching a site faster than the etiquette allows (a redirect's
  target included); working around a bot challenge; fetching the owner's own hosts or Workers.

## 2. Architecture

```
browser ──Access──▶ Worker "watch" (fetch)
                     │  verify the Access JWT (packages/edge-auth), Origin + CSRF for mutations
                     │  /api/v1/* ──▶ WatchState.fetch: the shared transcoder serves watch.ui.v1
                     │  everything else ──▶ ASSETS (the UI; /new by the single-page fallback)
                     ▼
              WatchState "watch-v1" (SQLite Durable Object)
                     │  alarm() ──▶ scheduler pass: due watches ──▶ pipeline ──▶ SQLite
                     └─ outbound fetch to the watched sites (the only external requests)
```

- The fetch handler stays thin (its budget: 10 ms of CPU per request): it verifies a JWT, checks a CSRF token and
  passes the request to the object. Everything else, the API included, runs in WatchState (30 s of CPU per
  invocation).
- WatchState schedules itself with `setAlarm()`; there is no cron trigger. An error is
  caught, logged as a code and the alarm re-armed 5 minutes later. A check that throws never stops the others: it is
  a failure of its own (`INTERNAL_ERROR`, §5), counts toward BROKEN and the auto-pause, and is retried with a delay
  that doubles from 5 minutes up to the regular interval, never sooner than 15 minutes after its request. Every API
  call arms an alarm when none is set (the fallback for a lost alarm), and writes that need a check soon bring it
  forward to a second from now.
- Configuration, rule state and evidence indexes live in the object's SQLite. Bounded reading captures and
  screenshots live in private R2 (§Page evidence); there is no D1 or KV.

## 3. A watch

`Watch` in `proto/watch/ui/v1/watch.proto`; the value rules the IDL cannot express are in
`worker/src/config.ts` and `worker/src/limits.ts`.

- `uri`: `https:` (or `http:` with `fetch_policy.allow_http`, which the UI warns about), no user, password or port,
  a DNS name with a dot: never an IP literal (also in its numeric spellings), `localhost`, a local suffix, or one of
  the owner's own names and every host under it (`OWN_SUFFIXES` in `deployment.ts`: the zone `ziyixi.science` and the
  account's `workers.dev` subdomain). The fragment is dropped.
- `source`, one of: `html` (visible text, optional include and exclude selectors in HTMLRewriter's subset, link
  addresses, landmarks), `feed`, `json` (a JSONPath subset: `$`, `.name`, `['name']`, `[n]`, `[*]`), `embedded`
  (`json_ld`, or `next_data` with a path), `block` (one block of a page the owner picked on its picture, as a text, a
  number, a date or a picture: §5 "A picked block"). The wire profile has no oneofs: the Worker refuses two kinds.
- `normalize`: `ignored_lines` (a suppressed change's "忽略这一行": exact lines dropped from both sides of every comparison),
  `disable_default_masks`, `mask_numbers`.
- `trigger`, one of: `any_change` (floors of lines and share), `text_appears`, `text_disappears`, `new_item`, `number`
  (thresholds, a direction, a share of change, a label), `availability` (JSON-LD only), `date` (earlier than before, or
  earlier than a given day), `picture` (the share of a picture block that looks different: its only trigger).
- `stability`: the confirmation fetch (HTML and picked blocks only: a minute later by default, or 15 to 120 minutes) or
  `skip_confirmation`.
- `check_interval_minutes`, `fetcher` (HTTP or BROWSER), `notify_policy` (DIGEST, URGENT, or NONE; the UI saves a
  new watch as NONE, so its changes stay in the change inbox and the assistant's morning brief unless the owner ticks the
  Tasks digest or urgent),
  `request_locale` (the Accept-Language, default `zh-CN,zh;q=0.9,en;q=0.8`: the object runs in one place, so the
  page's language must not depend on it), `ai` (refused when enabled), `fetch_policy`, `shadow_mode`.

The stored settings are the wire JSON of a Watch holding only these fields, so an AIP-134 mask applies field by field.
Two hashes of the settings decide what a check may reuse: the read hash (uri, source, the masks of normalize,
fetcher, locale, fetch policy) and the check hash (also the ignored lines, the trigger and the confirmation). A new
read hash makes the next check set a new notified state without a change, and confirms a change still pending as it
was seen, with a note ("设置已更改，未经二次确认"): its confirmation cannot be compared any more, and it is never dropped
unseen. A new check hash makes it evaluate the page again even if its bytes are the same, and a pending change is
evaluated again under the new settings at its confirmation fetch (what no longer fires is suppressed with its reason).
Ignored lines are not part of what is read: snapshots keep every line and comparisons drop the ignored ones on both
sides (`content.ts` `viewOf`), so an ignore, or its undo, keeps the notified state, a pending change and the small
differences adding up against it.

## 4. Fetch tiers and etiquette

Tiers, cheapest first:

0. **Structured sources**: feeds, JSON APIs, JSON-LD and `__NEXT_DATA__`. Data the site publishes as data: read
   before any text, never confirmed by a second fetch.
1. **Conditional GET**: with the last answer's `ETag`/`Last-Modified` when the settings did not change since. A 304
   skips the parse and the snapshot and writes only the scheduling rows (the watch and its host).
2. **Plain GET** with `Accept: text/markdown, text/html;q=0.9` (markdown only for a check whose watch has no
   selector; a preview always asks for HTML, so the block picker has elements) and a streaming HTMLRewriter extraction: character references decoded by the Worker (HTMLRewriter hands over source
   text), a depth counter for the dropped elements (`script`, `style`, `noscript`, `template`, `svg`, `iframe`, ...),
   no attributes kept, landmark regions dropped unless kept. The charset is decided first: the header's, else a BOM,
   else `<meta charset>` or `http-equiv` in the first 2 KiB, and the response is relabelled before HTMLRewriter reads
   it, so a GBK page that names its encoding only in a meta tag decodes. HTMLRewriter reads only ASCII-compatible
   encodings: a UTF-16 body (a BOM or the header) is decoded and handed on as UTF-8, and a meta that says utf-16 is
   read as UTF-8 (the HTML rule). An omitted `</head>` is closed by the first element that cannot be in `head`. The
   U+FFFD ratio gates mojibake; a body no parser can read is `PARSE_ERROR`, never an exception.
3. **Browser** (`FETCHER_BROWSER`): the official `@cloudflare/puppeteer` package opens one Browser Run session
   per check. Main-frame navigations pass the same async robots/host/redirect gate as HTTP; HTTP(S) subresources
   follow the URL policy too. Images, fonts and public frames may render; frame documents are not recursively
   extracted. The same page supplies its rendered HTML and a fixed 1280 × 960 JPEG (quality 65, at most 1 MiB). The
   screenshot is a viewport, not the full page. The session closes after capture, including failure. Text remains
   available when only the screenshot fails, with an explicit source error code. A rendered page whose text is too
   short fails `TOO_SHORT` like any page; its screenshot is still saved as evidence.
   The app retains its 480-second daily ledger under the account's shared allowance; a session is charged the time it
   reports or the time it took, whichever is longer. Budget exhaustion is
   `JS_QUOTA_EXHAUSTED`, never no change. The existing browser slot spaces new sessions at least 20 seconds
   apart, including manual previews. Browser checks retain their existing six-hour minimum interval.
   For a picked block the same page also runs our own small program in an isolated world (`worker/page/`), which finds
   the block and answers its text or picture; a capture (§5) runs it to list every block.

Etiquette (`worker/src/etiquette.ts`, `obtain.ts`, `fetcher.ts`, `scheduler.ts`):

- Each request names this agent (`ziyixi-watch/1.0`, no address) and sends the watch's Accept-Language; no cookie,
  no credential.
- Every request of a page fetch, the first and each redirect hop, passes one gate (`obtain.ts` `pageGate`), so a
  redirect's target gets exactly the etiquette of the watched host: its robots.txt for the hop's path, its backoff and
  spacing, its lock.
- robots.txt is respected by default: one cached verdict per host for a day; a 4xx allows everything, a 5xx, no
  answer, or a redirect our policy refuses (an IP literal, an own host, a sixth hop) disallows everything (RFC 9309:
  unreachable), cached an hour; an `http:` hop is followed for robots.txt alone (it is public and nothing private is
  sent); a file over 512 KiB is read up to that size (RFC 9309 §2.5). It is fetched right before the first request
  to a host it is missing for, as crawlers do; the robots.txt requests of one check share 6 requests. The owner can
  override it per watch (`fetch_policy.ignore_robots`).
- One request at a time per host, requests at least 30 s apart (a hop to the same host as the request before it
  follows at once): the host's next start is reserved (written) before a request is sent, and the request runs under
  the host's lock in WatchState (`host-locks.ts`), shared by the alarm's lanes and the owner's previews, so they never
  overlap however the clock moves. A 429 or 503 backs the host off for its `Retry-After` (capped at 7 days) or 15
  minutes doubling to a day. A watch whose host, or a redirect's host, is not ready is deferred to the moment it is;
  that is never a failure.
- The same URL is never fetched twice within 15 minutes, by a check (an owner's check included), a preview or a
  capture (`url_fetches`), with one exception: a page that differs, or a watch's first text, is read once more a minute
  later (`REREAD_SPACING_MS`), because only two reads close together tell what moves by itself (§5). The permission
  is one column (`watches.reread`), cleared as the request is made, so a URL is asked at most twice in 15 minutes and
  a second read that fails waits the 15 minutes like any other. It still passes robots.txt, the host's spacing and
  its backoff. A watch saved after its preview is first checked 15 minutes after the preview's fetch (a picked block a
  minute after its capture, as that early reread). A request is recorded on its watch as soon as it is made
  (`last_fetch_at`), also when the owner edits the watch meanwhile or the check fails later.
- Every check is stamped with the time it starts (`deps.now()`), not the alarm's: a pass may last minutes, and the
  host's spacing, the URL's 15 minutes and the confirmation fetch count from the real request.
- Every check is moved by up to ±10 % of its interval (deterministic per watch and slot, so tests need no seed).
- Redirects are followed by hand, at most 5, each hop's Location checked like a saved URI (no IP literal, no own
  host, no `http:` unless allowed).
- A body over 2 MiB is abandoned (`TOO_LARGE`); each request has a 15 s timer that covers it and its body and is
  always cleared.
- Each call of a bucket is waited for 30 seconds at most (`BUCKET_WAIT_MS`), so a silent one never holds the alarm: a
  check whose evidence cannot be saved goes on without it, and a backup's step is tried again like any failed one.
- Per alarm: at most 40 external requests (a check starts only with 12 left per check in flight: 6 for the page and its
  redirects, 6 for robots.txt files; so three concurrent checks never overrun it), at most 24 MiB of bodies (the parse
  is what costs CPU), at most 8 minutes of wall time, three hosts at a time. What is left stays due for the next alarm a
  second later.
- PreviewWatch and CapturePage obey the same rules (`owner-fetch.ts`): each answers a URL fetched within 15 minutes
  from its stored fetch (with the time it may fetch again), waits for the host's spacing (at most 30 s, once) and never fetches a host that is backing off.

## 5. The noise pipeline

Deterministic, in order (`worker/src/pipeline.ts`); D is a default, W a per-watch setting.

0. **Fetch and health gate** (`obtain.ts`, `extract/`, `health.ts`). A non-2xx answer, a bot challenge or block page
   (markers of Cloudflare, Akamai, Imperva, PerimeterX, DataDome, AWS WAF, captcha titles; those that ordinary pages
   carry too count only on an error answer or on a page that shows hardly any text; never worked around), a page that
   shows only placeholders ("Loading…") where the notified state had text, a
   content type that does not fit the source, an include selector that matched nothing, a page too short to be the
   page, mojibake, robots.txt, rate limiting, a timeout, a network error, too large, a refused redirect, a parse
   error, a missing trigger value, a picked block that is not surely found (`BLOCK_LOST`), the JS quota and an unexpected error of the check after its fetch
   (`INTERNAL_ERROR`) are all failures, never "no change". Three in a row make the
   watch BROKEN and put one `watch_broken` event in the outbox (always DIGEST: a broken page is never urgent); 14
   days of failures pause it (`BROKEN_TOO_LONG`, one `watch_paused` event). A success makes it ACTIVE again, and so
   does an edit of what it reads (its block picked again): its health then waits for the first check of that.
1. **Short-circuit**: a 304, or the same raw bytes (SHA-256) read with the same settings (the check hash), writes
   only the scheduling rows.
2. **Extraction** per source (W). Feeds and JSON give items with keys (a feed item's guid, id or link; a JSON
   value's `id`, `url`, `key` or `slug`, or a bare string without a space). Only NewItemTrigger compares keys, so an id
   made anew for every request is no difference to the others; such a key keeps its UUID, hash or `?v=` value, and only
   a request's own query values (a token, a session, a time stamp) are masked in it. JSON-LD gives one line per
   product offer and the first offer's availability. A paragraph longer than a line (2,000 characters) is split after
   its sentences and a long JSON value into its members, so what is far into it is watched too (`extract/long.ts`).
3. **Normalization** (D, W): NFKC, zero-width characters removed, whitespace collapsed; masks for relative times in
   English and Chinese (`3 minutes ago`, `in 5 min`, `3小时前`, `半小时前`, `三年前`, `刚刚`, `昨天 12:30`), times with
   seconds and the time part of ISO date-times, epoch milliseconds, UUIDs, long hex and base64 strings, nonce and
   cache-busting query values, copyright years; absolute dates and other numbers are kept (a price, a version, a date
   is often the point): a date followed by 前, "before" (`10月15日前`, `2026年前`), and a promised duration (`Ships in 3
   days`) are content, not load noise. Page text is untrusted: every repetition in a mask is bounded and anchored, so
   a mask costs linear time on any run of its own characters (tested per character class, and a 2 MiB page of such
   runs in the CPU test). `mask_numbers` masks the rest. `ignored_lines` are dropped when texts are compared, from
   both sides (§3). A check whose raw page changed but whose normalized text did not counts as masked
   (`health.masked_change_count`).
4. **Diff** against the notified state (a list whose snapshot was cut is compared up to the cut): Myers' algorithm
   on the lines after the common prefix and suffix, giving up
   after 1,000 edits for a multiset difference with the same counts. A change keeps at most 200 lines of at most 500
   characters, and at most 32 KiB of them as stored.
5. **Triggers** (W). AnyChangeTrigger and NewItemTrigger compare with the notified state, so small differences add up
   until they reach the floor; on an HTML source they are judged (below). The others are edges between the previous
   check's text and this one: they fire when
   their condition becomes true and not again while it stays true, but again after it was false in between (a
   restock after a sell-out is news again, at the very text told before too: the change then shows what differs from the
   previous check). NumberTrigger's `change_percent` is a share of the notified value. A change of a number, a day or an
   availability shows its lines, and the page before, from the check its value before is from. A
   difference is evaluated once: the same text is not recorded again until it changes.
6. **Confirmation** (D, W): a change of an HTML source waits about a minute for a second fetch. The same text
   confirms it. The page back at its notified state is a flicker: suppressed (`FLICKER`) for AnyChangeTrigger and
   NewItemTrigger, confirmed as `reverted` for the others. For those, a third version is evaluated again (from the
   text before the pending change) and becomes the candidate; the third new version in a row is decided as it stands.
   Feeds and structured
   sources are confirmed at once. All of this holds within the change's window, 4 confirmation delays of at least 15
   minutes from its
   detection plus the URL's 15 minutes (75 minutes by default, `CONFIRM_WINDOW_DELAYS`): a confirmation fetch that
   fails is retried 15 minutes later only within it, then the watch returns to its regular interval
   and the change is confirmed as it was seen ("二次确认未能抓取，按所见确认"); a page seen back at its notified
   state after the window (the confirmation was deferred by a backing-off host, say) is a confirmed, reverted change,
   never a flicker.
7. **AI judge**: off in v1 (`judge.ts`); `ai.enabled` is refused. The interface may only drop a change the rules
   confirmed, never confirm one they suppressed.
8. **Record and notify**: every suppressed difference is kept with its reason (`BELOW_THRESHOLD`, `TRIGGER_NOT_MET`,
   `FLICKER`, and the judge's three) for the owner to look at; a confirmed one moves the notified state and goes to the outbox
   with the watch's policy. Only for changes from before `TOLD_BY_FLOWS_FROM` (§7), a judged watch that already
   reported twice within a day waits for the digest from the third report on, also when it is URGENT
   (`URGENT_PER_DAY`).
   **Shadow mode** (W, 7 days from the write that sets it) confirms what the rules would drop, with the reason it
   would have had (`Change.shadow`), so the owner can see what a rule drops before relying on it.

Each check's writes are one transaction after every await, applied only if the watch's settings did not change while
it was fetched (an owner's update wins; the result is dropped, but its request still counts for the URL's 15
minutes). A check that throws after its fetch (a bug, a storage error) is recorded as `INTERNAL_ERROR` by the
scheduler: a failure like any other for BROKEN and the auto-pause, retried with a delay doubling from 5 minutes up to
the regular interval and never within 15 minutes of its request, so a deterministic bug cannot become a fetch loop.

### Real changes and small ones

Pages change all the time without saying anything new: counters, rotating recommendations, a reworded button, a new
layout. For an HTML source or a picked block watched for any change or new items, stages 4 to 6 therefore judge what the page says
(`judged-check.ts`, `real-change.ts`, `sense.ts`), never its code, against every read since the last report:

- **What moves by itself is small** (`SELF_CHANGING`). A difference is read again a minute later. A line counts only
  when both new reads have it (or both lack it) and no read since the last report did. A sentence whose number
  differs between two reads is a counter; a part of the page that showed two other texts since the last report takes
  turns. A watch's first text is read twice too, and what the two reads do not share is never taken as known
  (`learn`). The page's own movement is recorded once a day, with a count (`changes.repeats`).
- **What only reads differently is small.** `FORMAT_ONLY`: the same text in another order, punctuation, case, line
  splitting, or format of a date or number. `WORDING_ONLY`: a sentence with other words that carry no fact.
- **Everything else is real, also when it is not sure**, and only its real lines are shown and counted for the
  trigger's floor. A text that is one value (a price, a date) is compared as the value: a number that keeps moving a
  little is small until it leaves its usual range, counted from the value the owner was told.
- **Nothing that stays is dropped for good.** A text whose difference was small is remembered (`watches.reads`, the
  notified state and the 7 newest reads, `reads.ts`) and judged again at each check until it fills that memory: a
  line seen three reads in a row is real. One gap is left on purpose: a line that goes soon after a report, on a page
  whose parts take turns all the time.

Measured on 2026-12-22 on captures of 31 public sites, with edits made to their blocks: of 1,271 real ones 1,252 are
told, of 1,629 meaningless ones 12 (the exact comparison before: 842). Typed triggers, feeds,
JSON and embedded data keep the exact comparison: their texts are data, not prose. `skip_confirmation` leaves the
second read out, and with it what only two reads can tell.

A notified state stored before 2026-12-22 (long lines cut at 2,000 characters, long texts at 64 KiB, masked item
keys) is compared as far as it reaches. Where the new reading says more than the old one could, it is stored again
once without a change (`snapshot.ts` `isOutdated`), so the release itself reports nothing.

### A picked block

The owner opens a page in 添加, sees its picture and picks a block of it. Which block that is, the page's code cannot
say for long, so a watch keeps what a reader would go by.

- **CapturePage** (`capture.ts`) renders the page in the browser (tier 3, the etiquette of §4) and answers one JPEG of
  at most 10,000 CSS pixels from the top, the place, text, kind and source of at most 1,000 blocks, and the few the
  owner most likely came for: named numbers and dates near the top, the largest print first. No HTML of the page leaves
  the Worker. With a `watch` it also says where that watch's block is now, to pick it again. An address that answers a
  feed or JSON is handed to PreviewWatch without another request. The capture is kept 15 minutes (`captures`), and a
  watch made from it takes its first read a minute after it: that read is the capture's second look.
- **The fingerprint** (`worker/page/fingerprint.ts`, at most 4,000 characters of JSON) holds the texts beside the block,
  its own text and its shape without digits, the heading above it, its tag, id and classes as far as no build made them
  up, and how large and where it is. A capture's block also has a `title` of at most 24 letters: its own name, the
  words beside it or the heading above it, offered as the watch's name.
- **Finding a block again** (`worker/page/match.ts`) trusts the old selector first, if what stands there still fits;
  else it scores every block of the page and takes the best only when it is good enough and clearly better than the
  second. Otherwise the check fails `BLOCK_LOST`: never another block's text, never "no change". After each find the
  stored selector and fingerprint follow the page (`blocks`), so many small redesigns do not add up; the owner's
  settings stay. Measured on seven synthetic pages with 137 blocks: over six kinds of small redesign (new class names,
  another order, more wrappers, other tags, a banner above, only new values) 773 of 822 were found, none wrongly, and
  the other 49 were left to the owner; of 87 blocks taken out none was mistaken for another. When the whole page was made
  anew 59 of 126 were found, 3 were read with a word more than before, and 64 were left to the owner.
- **How it is read** (`block-read.ts`). The browser reads it first. When the page's own HTML shows the same text at its
  selector, plain requests read it from then on at the owner's interval; otherwise the browser does, every six hours at
  most (always so for a picture, and the page says so). A plain request cannot tell a redesign from a change, so the
  browser looks again before a change is confirmed, within a day of any other difference, and every week. These looks
  take at most half of the day's browser time and fall back to a plain read. A plain request that no longer reads the
  block hands it back to the browser a minute later; a page that is gone, a challenge page or a rate limit is a failure
  as for any watch.
- **A redesign is small.** When the browser finds the block elsewhere with the text it had, the difference the plain
  request saw is suppressed (`FORMAT_ONLY`, "页面改版了，要盯的那一块没变").
  For a typed condition an old selector can yield a different block's number or date. Once the browser locates the
  block elsewhere, use the last notified snapshot for that comparison. A lost block also discards the suspect
  previous value. A verified reading in the same place can still trigger a genuine return to a previous value.
  When every line of a judged text is explicitly ignored, keep the notified view until there is new text to compare.
- **A date** (`extract/date.ts`) is the first calendar day of the text. Without a year it is the nearest such day.
  The picker uses the same parser. A year and month alone cannot offer a day condition. English months must be
  complete names or standard abbreviations.
- **A picture** (`picture-read.ts`, `worker/page/picture.ts`) is two shots of the block a second apart, compared in the
  page with the notified picture (pixelmatch): what differs between the two shots moves by itself and is left out. A
  share under the trigger's floor (1 % by default) is the same picture only if enough of the frame stands still.
  Below 10% stable area the page returns `moving: 100`. Its zero differences are placeholders. The Worker records
  `SELF_CHANGING` and retains the notified picture. A change over the floor is confirmed like a text, by
  another look a minute later. A picture that never comes out the same twice is `SELF_CHANGING`, and for a day every
  further difference is one more of the same. The compared pictures are the snapshots' reading evidence, so without it
  the check fails.
- **How it is shown.** A text, number or date is written in the app's own type as it was last read, as its words alone
  (`web/src/words.ts`: the reading is saved as Markdown, whose marks and link addresses say nothing here); only a
  watched picture shows a piece of the page. A new watch is named after the block's label, or after the page when the
  block has none but its own first words, which are what may change.

PreviewWatch runs stages 0 to 5 for given settings without storing anything but the etiquette rows and the fetch
(below), and answers every stage: the fetch (status, type, charset and whether it came from a meta tag, redirects,
markdown, robots.txt, whether it was the stored fetch and when the URL may be fetched again), the failure, the page's
blocks each with a selector in
HTMLRewriter's subset (an id anchor or `body`, then `:nth-of-type` steps; generated-looking ids are skipped), the
extracted and normalized lines, the masks and ignored lines, items, the number and the availability, and for an
existing watch what its trigger would say now. A block inside a landmark (a nav, the body's header or footer) is
marked so; tapping it in 只看这些 counts it (an include selector that matches inside a landmark is the owner's
opt-in; one around a landmark, such as `body`, does not count the landmark). A page fetched for a preview is stored
(gzipped, a few rows, 15 minutes, one entry per URL whatever the source kind) so the owner can tap blocks one after
another without a new request; an object leaves memory after seconds without requests, so this cache is in SQLite,
not memory.

## 6. WatchState's storage

`worker/src/store.ts`, on `@ziyixi/worker-kit/store`'s `MeteredStore` (the row meter, meta and the AIP-155 request
log); regular history is pruned, while an undelivered outbox row stays until Tasks accepts it.
The schema includes the delivery inbox, immutable change context, private evidence indexes and
`backup_evidence` ([backup.md](backup.md): every table but `previews`, `captures` and that record is backed up). After an alarm the watches whose checks may have added rows are pruned
(`pruneWatches`, through the `(watch_id, state, id)` index: only that watch's rows are read); the global tables at
most once an hour and every watch once per UTC day (`pruneGlobal`).

| Table | Holds | Bound |
| --- | --- | --- |
| `watches` | the settings (wire JSON) and the scheduler's state: state, failures, last outcome and failure, validators, raw and seen hashes, the notified and previous snapshots, a pending change, the reads a judged page is compared with, the permission for one early second read, shadow end | 50 rows |
| `snapshots` | a Content (normalized lines, item keys, number, availability), gzipped JSON of at most 512 KiB (a larger text keeps its first lines and says it was cut) | 20 per watch, plus the notified, the previous, a pending one and the at most 8 remembered ones |
| `changes` | frozen bounded context and a recorded difference: state, reason (`small_reason` holds the judge's, which an older release does not know), repeats, shadow, trigger kind, summary, counts, kept diff (at most 32 KiB), values, times | 50 suppressed and 200 in all per watch: the oldest acknowledged go first, then suppressed, then confirmed ones beyond the 50 newest (never a pending one) |
| `hosts`, `robots` | the etiquette per host | one row per host |
| `ledger` | per UTC day: external requests, browser milliseconds, the browser's exhausted flag | 8 days |
| `requests` | AIP-155 request IDs with their first response | 24 hours |
| `previews` | PreviewWatch's stored fetches | 4 rows, 15 minutes |
| `captures` | CapturePage's stored pages: the picture and the gzipped blocks, at most 1.9 MB a row | 4 rows, 15 minutes |
| `blocks` | where a watched block was last found (selector, fingerprint), whether plain requests or the browser read it, and when the browser looks again | one row per watch |
| `url_fetches` | when each URL was last requested (a check, a preview or a capture), and the time before | 15 minutes |
| `notifications` | ordinary outbox and evidence feed | settled history: 30 days, at most 500 rows; undelivered Tasks notifications retained until handoff |
| `evidence_snapshots` | private R2 capture addresses and hashes | 20 recent captures per watch, plus current rule references |
| `evidence_deletions` | private object keys awaiting cleanup | drained in batches of 20 by the existing Alarm |
| `intents` | the sink's inbox (§7): each row's ID, kind, day, state, attempts, code; its frozen request until Tasks created it | 30 days (at most 10 a day) |
| `watch_hours`, `check_hours` | the overview's counts per UTC hour: a watch's changes confirmed and suppressed and its failed checks; per read method the checks, the failures, the answers and the milliseconds they took. Numbers only | 36 days, pruned with the global tables |
| `backup_evidence` | the backup kit's record of the files the daily backup copied into `watch-backups`, with their SHA-256 ([backup.md](backup.md)) | the copies the kept backups name (30 scheduled, the newest manual one) |

A check that finds nothing new writes a few rows (the watch, its host, the URL's fetch time); the day's request count
is written once per alarm. The schema version in `meta` advances through explicit migration steps.

## 7. Bindings, notifications

Bindings (`wrangler.toml`, `worker/src/env.ts`): `WATCH` (the object), `ASSETS`, `EVIDENCE_STORE` (private R2),
`BACKUPS` (private R2, the daily backups: [backup.md](backup.md)), `BACKUP_COPIES` (Storage's `BackupObjects`, their
[second copy](backup.md#second-copy)), `BROWSER` (Browser Run: tier 3 of §4), `SHELL` (Home's `ShellApps`, the private
rows of the app switcher), `TASKS` (Tasks' `TaskInbox` entrypoint with `props = { source = "watch" }`: it creates tasks
of this source only, and never reads, changes or deletes one; the notification sink); vars `PUBLIC_HOST`
(`watch.ziyixi.science`, the CSRF origin), `ACCESS_ISSUER`, `ACCESS_AUDIENCE`, and `BUILD_SHA` at deploy; secrets
`ACCESS_OWNER`, `ACCESS_OWNER_ALIASES` (the dashboard's owner, as for the links app). Local development and tests only:
`DEV_AUTH_BYPASS`, `DEV_MANUAL_ALARMS` (no alarm is armed; a clock the tests set; `/__dev/clock` and `/__dev/step` over
loopback), `DEV_FAKE_UPSTREAM` (every page request goes to a loopback server of synthetic sites),
`DEV_FETCH_TIMEOUT_MS`. The committed config never sets a `DEV_` var (`test_wrangler_configs.py`).

Since `TOLD_BY_FLOWS_FROM` (`worker/src/limits.ts`) the owner's tasks about watched pages come from 自动化
([flows/docs/design.md](../../flows/docs/design.md), section 8): its flows list the changes and the watches here. A change
confirmed, or a failure whose first failed check came, at or after that time makes no task here: its outbox row is written as
already delivered. The change stays in the change list (`ListChanges`), the failure also in the private feed. What follows is
for the events from before it.

Notifications (`worker/src/notify.ts`): an outbox filled in the same transaction as the state it reports:

- `change_confirmed` with the watch's policy (`digest` or `urgent`);
- `watch_broken` (always `digest`), once per run of failures;
- `watch_paused` (always `digest`), when the Worker pauses a watch.

An event carries IDs, a kind and a policy only. A `NotificationSink` takes events over synchronously, in the
transaction that marks them delivered, into its own durable inbox (so an event is never lost and never sent twice
whatever fails afterwards), then sends from that inbox after the transaction. `pendingCounts` is what ops-v1 reports.

The sink (`worker/src/tasks.ts`) is Tasks' `TaskInbox` entrypoint over the `TASKS` service binding (least privilege: `createInboxTask`
for source `watch` only; `proto/tasks/inbox/v1`):

- **The digest**: once a UTC day, at the first alarm from 14:00 UTC (`DIGEST_UTC_HOUR`; the alarm wakes for it),
  every pending event of both policies becomes one task `digest-<day>` with one subtask per watch (past 30 watches,
  the last one names how many more). A BROKEN or auto-paused watch is only ever in the digest. A day with nothing
  pending sends nothing.
- **Urgent changes**: each watch with a change confirmed on an URGENT watch gets its own task in the alarm that
  confirmed it, as `urgent-<change id>` (the watch's first change's ID). This app creates at most 10 tasks a UTC day
  (`INTENTS_PER_DAY`; TaskInbox itself refuses a 21st of a source with `daily_limit`), so an urgent task is frozen
  only while the rows still open (of any day: a failure carries them over) plus those created today, plus one slot for
  a digest not yet frozen today, stay below 10: nine on a normal day. An urgent change past that waits for the digest.
  When the digest is frozen, every open row Tasks surely never created (never sent, or every answer was
  `daily_limit`) is folded into it (its events join the digest, it ends `superseded`), and the digest is sent before
  any urgent task. A row whose answer was lost may already have its task and is never folded (it could repeat one).
- **What a task says**: only the owner's display name of the watch, the trigger type with a count (`数值 2 次变化`)
  or its trouble (`检查失效`, `已自动暂停`), and a link to the watch in this app,
  `https://watch.ziyixi.science/watches/<id>`. Never the page's text, a watched URL or a change summary: page content
  is untrusted (a page could address an assistant that reads the owner's tasks), and a watched URL leaves the object
  only through the owner API. A name is made one line (control characters and separators become spaces) and cut to
  200 code points. A name that holds the watched URL, its origin, its host or a parent domain of it is replaced by
  `监视 <id>` (`tasks.ts` `taskName`), and the UI never derives a name from the URL: the owner types it before saving
  (a shared `/new#u=` link's host is not the owner's text).
- **Delivery**: the shared outbox ([packages/notify-kit](../../packages/notify-kit/README.md)). Each request is frozen
  in `intents` with the events it took and sent with exactly those bytes until Tasks answers, so a lost answer never
  makes a second task; its retries, limits, retention, status facts and logs are the package's. The digest goes first.
- **What the owner sees of it**: `serviceStatus` counts the tasks written today, the confirmed changes that wait for the
  digest, and what Tasks did not take (tried and still open, or refused or given up today); the first screen's step 通知
  says so, the last one as a warning (`tasks.ts` `taskCounts`).

Without the binding (local development, most workerd tests) there is no sink and the outbox only fills; the change
inbox is always how the owner sees what changed.

**ops-v1** (`worker/src/ops.ts`, `worker/src/ops-status.ts`; `contracts/ops-v1` IMPLEMENTATION.md §3c): the named
entrypoint `Ops` answers the dashboard's service binding `WATCH` (no public route). `status()` holds counts and codes
only, from WatchState's SQLite: `watches_active`, `watches_paused`, `watches_broken`, `watches_failing`,
`changes_new` (counted up to 1,000 through `changes_state`), `fetches_today`, `notifications_pending`, `intents_open`
(frozen, the task not created yet), `intents_sent_today` (created in Tasks this UTC day), `backup_age_seconds` and
`last_backup_at` (the daily backup, [backup.md](backup.md)); signals `backup_stale` (critical: no complete backup for 3
days), `backup_failed`, `watches_broken`,
`scheduler_stale` (no pass for 12 hours while a watch is to be checked), `notify_unsettled` (a task still not created a
day after it was frozen, or one given up or refused this week), `guard_shed`, and those of the backup's
[second copy](backup.md#second-copy) and [restore drill](backup.md#the-monthly-drill); modes `maintenance` (always false) and
`notifications` (the TASKS binding is configured). Never a
watch's name, URL, page text or a diff. Its one write: it arms the alarm when none is set, so the dashboard's tick
(every 30 minutes) restarts a lost scheduler. `setGuard()` (the dashboard's 80 % rule, capability `guard`) defers
`scheduled_checks` (a scheduled check waits until the watch's last check is a day old: every watch is still checked
daily) and `daily_sweep` (the sweep of every watch's bounds waits for the shed's end); an owner's check, a pending
change's confirmation, previews, the owner API and the notifications go on. With capability `op_catalog` the same
entrypoint answers ops.catalog.v1 (`worker/src/op-runs.ts`): `runOp` and `getOpRun` of `backup_now`, a manual run of
the daily backup's job whose ledger is WatchState's table `op_runs` ([backup.md](backup.md) "Manual backups"), and of
`pause_checks`, a pause of every scheduled check until its `until` (at most 24 hours; an `until` at or before now ends
it): the scheduler then takes only the owner's own checks, changes no watch, and reports `op_paused` until the end.

### Private work monitoring

The `WatchApi` entrypoint serves the same generated WatchUiService through a service binding whose `access` prop must be
`read` or `read-write`; Personal MCP (the assistant's tools) and [`api`](../../api/README.md) (the owner's programs)
bind it. It forwards into WatchState; it does not add a fetcher, store or scheduler. The public forwarding path strips
the private marker, and the transcoder refuses `PollWatchEvents` without it. A picked block is answered here without its
fingerprint, which only Watch can read.

The optional `Watch.intent` is at most 200 characters. It is deliberately absent from `readHash` and `checkHash`:
changing the work goal does not reset the deterministic comparison. The assistant can read and judge the candidate against
the current work goal, recording relevance and reasons in the work log. The Worker still decides only its existing
rules and confirmation. A semantic decision never alters baseline, ignored lines or `Change.classifier`.

`NotifyPolicy.NONE` retains checks and the change inbox without creating Tasks. `enqueue` still inserts the same
immutable event, settling its unused Tasks delivery at creation. Health transitions respect NONE too. The feed
reads all event rows, including those delivered to Tasks; it does not consume `delivered_at`. Existing watches
continue to default to DIGEST.

`PollWatchEvents` starts from an explicit baseline and returns ascending transition sequences, a persistent opaque
cursor and `has_more`; each page contains at most 100 events and no page content. It carries reading-evidence
changes (inserted when a capture is saved; see Page evidence) and health transitions, never the rule
confirmations of Tasks' outbox. The SQLite autoincrement sequence retains the head after deletion; pruning records
the highest expired sequence. A cursor below that floor fails as `CURSOR_EXPIRED` instead of silently skipping
history. Retention stays at 30 days or 500 events; the private reader then takes a new baseline and reports the gap
as unknown history (the changes stay readable through `ListChanges`).

Each change freezes normalized context around changed lines while both compared texts exist: at most 40 lines,
500 characters per line and 8 KiB JSON per side. Insertions and deletions include neighboring unchanged anchors
on the opposite side. Evidence survives snapshot pruning. Old changes have `context_available = false`; new
changes flag extraction, snapshot and context losses as `context_truncated`. A snapshot predating the explicit
completeness marker is also treated as incomplete. These fields describe evidence; they do not classify relevance.

## 8. HTTP surface, limits and cost

- The whole host is behind the Access application "watch". The Worker verifies the JWT on every path but
  `/health` (liveness, the build, no data). Mutations require exact allowed Origin, a bounded nonempty `X-CSRF-Token` header
  (current clients send `1`) and JSON media type, checked before reading the body. No CSRF signing key or cookie is used.
- `/api/v1/*`: WatchUiService through the shared transcoder (AIP-131/132/133/134/135, `:pause`, `:resume`,
  `:check`, `watches:preview`, `watches:capture`, `watches/-/changes?filter=state = NEW`, `:acknowledge`,
  `watches/-/changes:acknowledge` and `:unacknowledge`, `serviceStatus`), AIP-154
  etags (a mask names `etag` for the shared client to send it), AIP-155 request IDs (one transaction with the
  mutation; a repeat answers the first response, another rpc or resource is BAD_REQUEST), AIP-158 page tokens and
  the AIP-160 subsets. Errors are google.rpc.Status bodies with Chinese LocalizedMessages; storage is the object's
  own, so anything unexpected is INTERNAL.
- Every response: `no-store` (immutable for the UI's hashed files), `nosniff`, no referrer, never framed, the strict
  CSP. A refusal logs one line (request ID, status, reason); an alarm logs counts; a failed check logs its watch ID
  and an error code. Invocation logs are off: they would record URLs. Spans may go to our own trace store
  alone, which drops every URL ([traces](../../traces/README.md)).

CPU, serialization and SQLite read/write budgets are executable checks in `worker/test/runtime/cpu.test.ts`,
`rows.test.ts` and `ops.test.ts`, selected through `//watch:check`. The HTTP handler stays thin; extraction,
confirmation and storage run in WatchState. Tests use synthetic pages, injected clocks and the reference CPU meter.
Per-path limits remain assertions rather than estimates of a typical day.

With the synthetic full-history fixture, 15 checks read 5,025 rows and wrote 395. The 29 unchanged checks read
905 and wrote 228. A lost block clears the previous value in the same watch update as its failure.
One `AcknowledgeChanges` marks at most 500 changes: in the same fixture it read 3,500 rows and wrote 1,502, and
`UnacknowledgeChanges` for those 500 read 1,000 and wrote 1,502.

The first page reads one `Activity` (`GET /api/v1/activity`): 29 days of both hourly tables, each through its primary key
(`hour` first), so at most 696 hours of three read methods and the hours a watch did something in. A check writes one
`check_hours` row, and one `watch_hours` row only when it confirmed, suppressed or failed something. The counts of changes
were filled in once from the changes still kept; checks before the tables existed are unknown, and the answer says since when
they are counted (`record_start_time`).

A private feed page reads its sequence, retention floor and at most 101 indexed events (one extra for `has_more`);
an idle poll reads at most four rows and writes none. Frozen context adds at most 8 KiB per side without another row.

## 9. The UI

`web/`: plain DOM and TypeScript (no framework), Chinese, mobile first, on the shared tokens (`@ziyixi/ui-tokens`), no external font, script or image, and nothing but its own API through the shared typed client.
The page and its files open from the device ([offline-shell](../../packages/offline-shell/README.md)); no answer of the
API is kept there. The header is the 阅读 suite's bar (`@ziyixi/ui-shell`): under its 网页监视 tab the pages 变化, 监视 and 运行,
and 添加 as the page's action on the right.

On return to the tab, the shared `onShownAgain` refreshes a view after five minutes or on a new local day.
The add flows and unsaved settings, including those of a picked block, stay untouched. An open dialog stays in place.
Back closes a detail opened on the current page. The shared toast shows Undo inside that dialog.
The overview counts automatically paused watches among unreadable pages. The reading step names how many stopped.
Manual pauses stay separate. The list keeps its filter in `/watches?q=…`, replacing the current entry while typing.
The page saves the scroll position with that entry before leaving and restores it after the filtered rows load.

- `/`: what happened, as the shared charts (`@ziyixi/ui-charts`), in one screen. A line of facts; the five steps of a
  check (检查, 读取, 比较, 过滤, 通知) with today's numbers; which page changed on which of 28 days (two weeks on a phone), a
  failed day a diamond; the latest changes; changes and noise a day; how long a read takes by method. A click opens one
  window, its chart first: a change with its diff; a page's 28 days, then the picked day's changes; a day over all pages;
  the checks a day; the pages that fail; one method's days. A pick inside changes that window, a second never opens.
  `/?watch=<id>` opens with that watch's window. The Worker counts by UTC hour and the page adds the hours up to the
  browser's days (`src/activity.ts`); what was not counted yet is drawn as unknown, never as zero.
- `/?range=7d` (全部变化): every change by the time it was found (`src/views/record.ts`). The time is chosen over a chart of
  the changes a day, by the hour for two days or less: the last `24h`, `7d` or `28d`, or a stretch picked by hand
  (`2026-09-25_2026-09-28`). Under it the changes of that time stand one line each, 20 at a time: the real ones, those not
  read (`&show=new`) or what the rules dropped, with the reason (`&show=noise`). It reads `ListChanges` with `start_time` and
  `end_time`, which are bounds on the change IDs (they begin with their time), so a page reads no row outside the time.
  When the charts cannot be read the list still is. Beside those not read stands 都看过了: it marks the unread changes of
  that time as read, at most 500 at a time, and 撤销 in the toast makes just those unread again. It goes up to the newest
  confirmation among the lines shown (`latest_resolve_time`): one found since, or found before and confirmed since, stays
  unread. After a failed read it waits until the lines are those of the time chosen.
- A change shown in a window is read: the page acknowledges it, and nothing has to be pressed. A suppressed change offers
  "忽略这一行" per line there, which adds the line to the watch's ignored lines (dropped from both sides of every comparison
  from the next check on; the notified state stays). The toast offers 撤销 at once; every ignored line can be taken back
  later in the window or on the watch's page.
- `/watches`, `/watches/<id>`: each watch's health in words (in the list also its changes a day), check now, pause or resume, delete, the settings form
  and the changes by state. The form keeps the stored watch under its draft and saves with an update_mask of the
  fields it edits (and the etag: an edit made elsewhere is refused and the latest loaded), so what it does not show
  (the confirmation delay, a trigger's share, the AI intent) survives a save and the ignored lines are never written
  back stale. 立即检查 shows what it found by itself (`src/check-now.ts`): the page reads the watch every 3 seconds from the
  time its check may start until it is done, for two minutes at most, and once more after the read that confirms a change;
  a new watch's page shows its first check the same way. The form offers the masks (numbers too, or none of the
  defaults), whether landmarks count, and lists the ignored lines, each with 取消忽略; the watch's own suppressed changes offer 取消忽略 on a line still ignored.
- `/status` (运行): the health view, in one screen: a line on the scheduler, the request count and the backup; the checks a
  day by read method; the browser ledger; which page could not be read on which day, those that fail now first; how often the
  pages are checked. A page's window says what is wrong with it (blocked, robots.txt, rate limited, JS quota, an error).
- `/new` and `/new#u=<encoded url>`: the add flow, picking on the page's picture (`src/picker/`, `src/views/add.ts`). The
  fragment carries the URL from the phone's share sheet or a bookmarklet and never reaches a server; the page fills the
  box with it, shows its host and removes the fragment from the address bar and history, and fetches nothing until the
  owner taps 打开网页 (the watch host is public in this repository: a link anyone sends must not make the Worker request
  a URL, a beacon, by being opened). Then CapturePage's picture stands there with a piece of glass on it.
  - The glass (`glass.ts`, `geometry.ts`) goes to the smallest block under the pointer and names it. It is the same
    picture drawn larger, no filter, so it works in every browser and costs one layout-free frame: 1,000 blocks on a
    10,000-pixel page stay at 60 frames a second. The real pointer is never hidden. It stays while the pointer crosses
    the gaps between lines, and is at least as large as a finger. With reduced motion it jumps instead of gliding.
  - A click picks the block, a finger's first tap aims and its 盯它 button picks. 大一点 and 小一点 move between a block
    and the ones around and in it. Each picked block is one watch, with its own name and condition (`conditions.ts`):
    any change, larger or smaller or past a value for a number, earlier for a date, a share for a picture. 这一页里像是会变的
    offers the likely blocks before anything is picked.
  - Saving is one POST with CSRF per block; one whose answer was lost is repeated with the same request_id and answers
    the watch the first one made.
- `/new?watch=<id>`: the same page to pick a watch's block again after `BLOCK_LOST` or a change of mind (重新选). It opens
  with the block where the page has it now, or with the likeliest ones, and saves only the source and what was edited. On
  that block, where the page surely has it, a condition kept as it was stays as it is stored; on another one it is saved
  anew, so that 到某个数 is waited for from the side that block's number is on now. The history stays.
- `/new/whole`, `/new/whole#u=…`: watching a whole page, a feed or a JSON address, linked from `/new` and offered there
  when a page cannot be pictured (an address that answered data arrives with the data source that reads it). The owner
  taps 预览, then taps blocks to build include ("只看这些") or exclude ("排除这些")
  selectors (a landmark block says it does not count unless picked), sees the lines that will be compared, adjusts the
  settings and saves. Another address needs its own preview, and saving one that could not be read is asked again.
- A watch of a picked block shows what the block is now in the list and on its page: its last picture if it is watched
  as a picture (§5), its words otherwise. Its window has its own short settings (name, condition, interval, whether to
  make a task, the ignored lines) instead of the form of whole pages, which could not show its source. A changed picture is shown as the
  two pictures, before and after (`views/block.ts`).
- Screen readers: the preview is not a live region (it is rebuilt on every tap); a status line says how many lines
  will be compared and how many blocks are picked. Diff lines say 新增/删除 in words with the glyph hidden, and each
  line's button names its line.

## 10. Tests

All hermetic: synthetic content only, the only network is loopback, clocks are injected.

- Unit (`//watch/worker:check`): normalization and every mask (deadlines kept, linear on hostile runs), the
  diff, the triggers (edges, floors, values, the kept diff's bytes), the judge (`test/real-change.test.ts`: every kind
  of small and real change, counters, turns, settling, values and drift), robots.txt, scheduling and backoff, the URL
  policy (the own names), JSONPath, feeds, JSON-LD, markdown, numbers, charsets (GBK), the health gate, snapshots,
  settings and hashes, the fetch with a stub (redirects, the hop gate, caps, per-request timers), the browser ledger,
  the dev rewrite.
- Faults (`//watch/faults:check`, [service kit](../../docs/service-kit.md#tests-with-faults)): the production bundle with its
  real alarms while a site, the evidence or the backup bucket, Tasks, Storage or Home never answers; the other checks go on.
- Workerd (`//watch:check`): Miniflare runs the bundled Worker with a real SQLite WatchState; every request it
  makes goes to `test/fake-sites.ts` through the outbound service, a proxy Worker that streams each body as it is read
  (`test/runtime/fake-net.ts`: a body written ahead of a busy WatchState into Miniflare's loopback connection crawled
  on Linux 6.17 runners), so nothing leaves the machine. A probe Worker calls `step(now)`, `setClock(now)` and
  test-only reads (rows, the row meter) over the object binding; a fake site may move the clock while its request is
  out. Files cover every tier, the etiquette as the sites see it (redirect targets' robots.txt and backoff, one
  request at a time per host across previews and the alarm, the URL's 15 minutes for previews and edits, the time each
  check is stamped with), every stage, every trigger, confirmation, flicker, third versions and the window, a judged page through
  its reads (`runtime/judged.test.ts`), ignored
  lines with a change pending, a check that throws, BROKEN and the auto-pause, GBK, UTF-16, an omitted `</head>`,
  masks, shadow mode, the API surface (AIP-155 replays), the browser tier (the production renderer on a synthetic
  launcher, `test/stubs/browser-state.ts`; the ledger charges failed renders), real alarms, storage bounds, the rows
  budget and the CPU (§8).
- UI (`//watch/web:check`, jsdom): the transport, the formats, the days and totals behind the charts, the windows a mark
  opens (one at a time), every change by its time with ignore and undo, reading a change by opening it, the add
  flow from a fragment (nothing fetched before 预览, the fragment cleared) with the block picker, a create whose
  response was lost, the settings form's round trip and mask, taking an ignored line back, accessibility, what the
  health page says of a page that fails, a stale save; no external URL, no `fetch` but the shared client's, no HTML from
  strings.
- Local: `wrangler dev` with `DEV_FAKE_UPSTREAM` and `worker/test/runtime/serve-fake-sites.ts` ([README](../README.md#维护)).

## Page evidence (2026-10-23)

Reading evidence is captured before the raw-HTML and normalized-text short circuits. The HTTP extractor retains
unmasked Markdown headings, lists, tables, labels/links and page metadata. Rendered captures additionally keep the
JPEG. This representation is independent of the small normalized `Content` used by existing typed rules; a feed, JSON or
embedded source's capture is its rule extraction's own lines, parsed once. No model, OCR or semantic judge runs in Watch.

SQLite's `evidence_snapshots` indexes immutable text object addresses and content/image hashes; private
`EVIDENCE_STORE` (`watch-evidence`) holds bounded JSON documents and JPEGs. Image hashes reuse exact image bytes;
a capture compared equal reuses the latest ready snapshot. The comparison is the title and Markdown after the default
masks, with link and image query strings removed, plus the image bytes; capture time, URI, links and metadata are
stored but not compared, so per-request tokens never wake the assistant. A changed text or image creates a candidate even when
an ordinary rule would suppress it. The private feed returns only those candidates and health, never the ordinary rule
confirmations (Tasks' outbox). Notifications carry refs only; the paired snapshots are read through the authenticated
API, not refetched from today's page.

The latest 20 reading captures per watch and the rule baseline/previous/pending references are retained.
Normal pruning/deletion queues private object cleanup for the
existing Alarm; image objects still referenced by a retained capture stay. Interrupted uploads remain indexed and
are reclaimed at the serialized scheduler boundary. An R2 failure leaves that one check without capture refs (logged
as a code) while its rules run as usual; the next capture compares with the last saved one, so no change is lost. Historical
reading refs may expire; existing frozen short text context remains. `GetSnapshot` and `GetSnapshotImage` report
unavailable/expired evidence explicitly and do not reconstruct an old page from a new request.

MCP `watch_read` returns one Unicode-safe Markdown window plus metadata; `watch_view` returns the saved
JPEG as real MCP image content. The assistant judges relevance, records its decision in Work and decides subsequent action.
The UI lazily reads current and before/after evidence in existing watch/change details. Historical records without
capture refs remain readable using their original frozen context.
