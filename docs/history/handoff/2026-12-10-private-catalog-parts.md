# Home's private registration travels in parts

Branch: claude/project-thread-e2j4ib
Status: merged
Archived: 2026-12-10

## Done

- Home reads its private registration from the Worker secrets `PRIVATE_CATALOG` and `PRIVATE_CATALOG_01` to
  `PRIVATE_CATALOG_07` (`worker/src/private-catalog.ts` `joinPrivateCatalog`; at most 4 KiB a part, 32 KiB in all, the
  parser's existing bound), like the ops policy's parts. One secret capped the registration at Cloudflare's 5 KB, and
  the generated one had about 20 bytes left: the next private app could not have joined Home.
- The release cuts the registration into all eight parts, the unused ones a single space, so no older part survives
  (`deploy/private-catalog.mjs` `splitPrivateCatalog`); a registration the secrets map carried is read (a part up to one
  Worker secret) and cut the same way. `deploy/ops-policy.mjs` reads the registration from its parts.
- The first part keeps the old name, so a registration that was one secret still reads.
- dashboard/app.toml declares the parts; cloud-config secrets manifests and drift-desired regenerated.

## Next

- The private repository's test that holds the generated registration under one Worker secret can rise to Home's
  32 KiB bound once this release is live.
