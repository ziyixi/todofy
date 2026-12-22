# Browser Run client 3.0.0

Branch: claude/deps-puppeteer-20261221
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: watch, dependencies

## Done

- Weekly dependency run, a major from the dashboard: `@cloudflare/puppeteer` 2.0.1 → 3.0.0, used only by Watch's
  browser fetcher.
- Compared the two packages: the client follows a newer upstream Puppeteer. Session IDs are validated before a connect,
  request interception keeps its interface, and nothing Watch calls was removed.

## After release

- Watch's own release probes; the next browser-fetched watch renders as before.
