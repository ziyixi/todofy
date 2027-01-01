# Architecture

Two Cloudflare Workers, deployed from GitHub Actions. Visitor requests use static
assets only. The relay dispatches a daily content sync and accepts the Home owner's manual sync through
a private service binding; only Actions reads Notion and builds the website.

```text
Notion Blog (Draft / Published)
  │ full snapshot read, once per release
  ▼
website-release.yml ◄── daily relay / Home 立即同步 / code push / manual recovery
  │ green commit → snapshot → compare identity
  │ unchanged: successful check receipt, no deploy
  │ changed: build → verify → upload → deploy → live verify (rollback on failure)
  ▼
Website Worker (static assets only)
  └── GitHub website-release ledger + website-content-sync check receipts → Home status
```

## Hostnames

Production configuration: `www.ziyixi.science` and the apex `ziyixi.science` are the two Workers
Custom Domains of `ziyixi-website`, listed in [`wrangler.toml`](../wrangler.toml), and both serve the same
static site. `www` is canonical: every page carries `<link rel="canonical">` to `https://www.ziyixi.science`,
and the feed, sitemap and Open Graph URLs use it. The apex answers with the same pages (status 200, no
redirect). Nothing else is attached to the Worker: no zone route, no preview host, no `*.workers.dev`. The
apex keeps its MX, SPF/`apple-domain` TXT, `_dmarc` and DKIM records; never touch them.

`routes` in `wrangler.toml` is the Worker's complete set of Custom Domains: each release's
`wrangler triggers deploy` replaces the attached set with it (a no-op while the two agree), so the file must
always match the live state. Removing a line detaches that hostname at the next release; adding one creates
its DNS record and certificate. The release's hostname guard ([`tools/cf-guard`](../../tools/cf-guard/README.md))
refuses a removal, and an addition that would take over another Worker's hostname or an existing DNS
record (or whose DNS records its token cannot read), unless the release step allows that exact hostname. The release verifies the whole route contract on `www` and the build
identity on the apex ([`release.md`](release.md)).

The apex and `www` share the website certificate. Keeping them on the same website Worker prevents a website
connection from being coalesced onto unrelated app hosts. The former apex redirect Worker and Vercel origin are
retired. Do not restore their routes or touch the apex mail records when changing the site.

## The site: static export on Workers Static Assets

- `next build` with `output: "export"` writes `out/`: one HTML file per route (`blog.html`,
  `blog/<slug>.html`), the RSC segment payloads (`**/__next.*.txt`) that client navigation fetches,
  `build-info.json`, `publication-state.json`, `feed.xml`, `sitemap.xml`, `robots.txt`, `404.html`. All
  routes are static (`dynamicParams = false`, `force-static` route handlers).
- A page keeps whatever the build wrote until the next build, which only a change of code or content starts. What
  depends on the day, such as the year in the footer
  ([`CurrentYear.tsx`](../src/components/CurrentYear.tsx)), is therefore set in the visitor's browser.
- The Worker has no script (`wrangler.toml` has no `main`). Requests for static assets are free and do not
  count as Worker requests or CPU. `html_handling = "auto-trailing-slash"` serves
  `/blog` from `blog.html`; the trailing-slash form of every canonical page and feed path (`/blog/`,
  `/blog/<slug>/`, `/feed.xml/`, …) is a **308** from `_redirects` (below), and only
  `.html` forms such as `/blog.html` get html_handling's 307. `not_found_handling = "404-page"` answers
  unknown paths with `404.html` and status 404. `finalize.ts` removes Next's internal `_not-found` copy,
  so `/_not-found` is a 404 too.
- **Accepted, because only a Worker script could change it**: `/404` answers the not-found page with
  status **200** (auto-trailing-slash serves `404.html` for it; the page is `noindex`); `OPTIONS` answers
  405 (simple cross-origin GETs need no preflight); the former Vercel site's `/_next/image?url=…` URLs
  answer 404 (`_redirects` cannot match a query string).
- `workers_dev = false` and `preview_urls = false`: no `*.workers.dev` copy and no public per-version URL.
- **Headers** (`out/_headers`, from [`scripts/export/site-files.ts`](../scripts/export/site-files.ts)):
  on every path Referrer-Policy, X-Content-Type-Options, X-Frame-Options DENY, Permissions-Policy,
  `Strict-Transport-Security: max-age=63072000` (the zone's own HSTS is off; no includeSubDomains or
  preload, other subdomains are separate apps) and `Access-Control-Allow-Origin: *` (browser-based feed
  readers rely on it); `no-store` on `/build-info.json` and `/publication-state.json` (the release
  verifier and the Home status reader read them and refuse cached answers);
  `application/rss+xml; charset=utf-8` on `/feed.xml`; `immutable` on the content-addressed
  `/_next/static/*`, `/media/*` and `/_img/*`.
- **Redirects** (`out/_redirects`): the snapshot's slug-change and configured redirects as literal 308
  rules, each also in its trailing-slash form (`/blog/old/` → new slug), plus `<path>/ → <path>` 308 for
  every canonical page, post and feed path (validated again: no placeholders or splats, internal
  targets, at most 2,000 lines). Redirects run before assets and html_handling. A lowercase
  percent-encoded old URL first gets the platform's 307 to the uppercase form, then the 308. Rules here
  cannot match a host, so the apex is not redirected: it serves the same pages, whose canonical links
  name `www` (see Hostnames).
- **Limits** checked by `scripts/export/finalize.ts`: at most 20,000 files per version and every file
  under 25 MiB. The Notion media downloader caps video and attachments at
  24 MiB (images 20 MiB) to stay below it.

## Images

There is no request-time image optimizer, so the content step makes the
variants at build time ([`scripts/images/prepare.ts`](../scripts/images/prepare.ts)):

- Sources: the profile portrait and every PNG/JPEG/WebP article image of the snapshot. For each, WebP files
  (quality 75) at every configured width below its own width, plus its own width, named
  `/_img/<first 20 hex of sha256(source)>-<width>.webp`; stale variants are removed.
- Widths ([`src/lib/images/config.ts`](../src/lib/images/config.ts)): `imageSizes` 64/128/160/256/320
  (the portrait is 128 or 160 CSS px) and `deviceSizes` 384–1360 (article images are at most 680 CSS px,
  2x on high-density screens). `next/image` only ever asks for these widths.
- The custom loader ([`src/lib/images/loader.ts`](../src/lib/images/loader.ts)) maps `(src, width)` to the
  smallest variant at least that wide, from `.generated/images.json`. Unknown sources (GIF, SVG, external)
  keep their original URL. The lightbox still opens the full-size `/media/<sha256>.<ext>`.
- A picture from Notion is published without what a camera or an editor recorded beside it
  ([`scripts/content/notion/picture.ts`](../scripts/content/notion/picture.ts)): only its pixels, colour profile,
  animation and orientation stay, and the content address is that of the published file. JPEG, PNG, WebP and GIF are
  not re-encoded; an AVIF with such data is. An image attached as a file block is treated the same; video, audio,
  PDF and other attachments are published as uploaded. Recorded dimensions are what a browser shows: one frame, after
  the orientation is applied.
- The Open Graph image is the original portrait PNG (crawlers fetch it rarely).

## Release state

GitHub Deployment records (task `website-release`, environment `production`) in this repository hold the
state between releases: the Worker version, its predecessor, the live hostname, the content registry (slug
history and feed GUIDs, which drive automatic slug-change redirects and the non-empty → empty guard) and
the route contract. See [`release.md`](release.md).

## Daily content sync

The relay asks for one ordinary release per day, and again after a run that left no good check, up to three
runs. Home offers **立即同步** for a quicker update. Both use the same release workflow and concurrency lock as
code pushes. The relay does not need a Notion token; Draft/Published and content remain in the Actions snapshot
pipeline.

The complete snapshot is hashed on every release, including child blocks and media. A matching identity
creates a successful content-check receipt and skips the build/deploy. A changed identity becomes
successful only after the live hostname serves the verified release. GitHub run state, content-check
receipts, the accepted release ledger and live identity are read together to show actual progress and
failures in Home. See [release stages and receipt contract](release.md).

## Costs

Static asset requests are free and do not run Worker code. The relay has one scheduled invocation an hour
plus owner actions/status reads. Notion content downloads and builds run in GitHub Actions on standard
public-repository runners.

Analytics is not part of the site's configured visitor path. Adding a beacon requires a separate owner decision.

## Visual reference

The approved [v6 concept](../doc/assets/homepage-concept-v6.png) records the compact academic layout: About before
Blog/publications, left-aligned text navigation, an unframed portrait, Source Sans/Source Serif and a muted background.
The actual portrait and bibliographic data come from committed content, not generated concept text or likeness.
Current responsive dimensions and focus states belong to the CSS/components and browser checks; the concept is not
a pixel or mobile acceptance result. Font licenses remain beside the bundled fonts.
