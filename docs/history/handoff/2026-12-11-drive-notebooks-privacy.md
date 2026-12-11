# Drive notebook privacy policy page

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- `website/src/app/privacy/drive-notebooks/page.tsx`: the privacy policy a Google OAuth consent screen names for the
  owner's private research workspace's Drive notebook folder grant (`drive.file` only). Google asks for a home page and
  a privacy policy link before an External app can leave Testing.
- The route joins the release's route contract, the fixed routes a content redirect may not shadow, the public paths an
  article may link to, the sitemap, and the e2e checks (page, canonical and Open Graph, trailing-slash 308, axe).
- The same pull request makes `deploy-vps` pass `--expect-current` on every new VPS release (platform hardening
  follow-up step 4).

## After merge

- The website release serves `/privacy/drive-notebooks`; the consent screen's Branding page names it, and the app is
  In production (done from the console on 2026-12-11, before the page went live).
