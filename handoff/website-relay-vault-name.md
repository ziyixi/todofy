# The website relay's name in the vault report

Updated: 2026-12-24
Area: website-relay, dashboard
Check: agent: goes with the vault comparison, which is being removed; nobody moves the name before that

## Remaining

The relay became its own app, and what Home knows about its token is still filed under the website.

1. Move that name to `website-relay`, by the private operations notes ("A credential whose app was renamed" in the
   private repository's `ci/README.md`).
2. After that take `website-relay` out of `VAULT_REPORT_EXEMPT` in `tools/service-catalog/catalog.py`, run the generator
   and merge.

## After release

- Home's vault card lists the relay's token as current.
