# The website relay's name in the vault report

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: website-relay, dashboard
Check: owner: none; an agent moves one stored name to the new app and drops an exemption

## Remaining

1. The relay became its own app, and what Home knows about its token is still filed under the website. Move that name to
   `website-relay`, as the private operations notes describe for a renamed app.
2. In the same change take `website-relay` out of `VAULT_REPORT_EXEMPT` in `tools/service-catalog/catalog.py` and run
   the generator.

## After release

- Home's vault card lists the relay's token as current.
