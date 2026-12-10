# Platform capability gaps

Branch: none
Status: follow-up
Updated: 2026-12-10

## Remaining

Capabilities the apps' `[platform]` declarations mark `opt_out = "pending"` with this handoff
(docs/service-catalog.md "Platform capabilities"). Each fix replaces its opt-out with the declaration in the same PR;
remove its line here, and archive this file once no app.toml names it
(`//tools/service-catalog:completeness_test` fails while a pending capability names an archived handoff).

- Newsletter and the platform's release ledger: one off-site copy only. The daily `platform-backup` job writes both
  SQLite databases into Storage's `vps-copies`; there is no second copy outside Storage.
- Model Router: its daily R2 backup has no restore drill (no second copy, so Storage's monthly drill does not reach it).
- Recall: its Dropbox archive (`recall-archive-v1`) is never read back and checked against the change feed.

## Evidence

`python3 tools/service-catalog/completeness.py` lists every capability that is still pending and the handoff it names.
