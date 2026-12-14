# Every declared status code has its ops rule, and CI keeps it so

Branch: claude/project-thread-p0y83p
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Updated the `private` submodule pin: the private ops policy now lists, with a rule each, 38 codes (counted per
  source) that Home already raised as items with no rule, so the ops round had no hint and could write any plan:
  Storage's drill, VPS, KV and code backup, copy and rolling retention warnings; the apps' own restore drills;
  Fleet's workload codes (also on the Newsletter's and the Codex gateway's statuses); Mail Hero's retention hold; the
  component library's `access_not_configured`; Home's drill and code backup workflow codes, `capability_unreported`
  and the vault copy codes. Most get a code-change plan that Home approves by policy and a fix run takes; Storage's
  are harmless for a day while its Dropbox connection or maintenance item is open.
- `private-check.yml`: on branch pushes the plan job runs the pinned revision's `ops/check_inventory.py`, which fails
  when an `ops_v1` entry of an `app.toml` declares a code the inventory lacks (a fixed code and a count only; a
  revision without it is skipped). Test in `.github/scripts/test_bazel_ci.py`; described in `docs/ci-cd.md`.

## Checks after release

- Home's next ops round cites a rule on every open item; an open Storage `copy_retention_failed`, `kv_copy_stale` or
  similar shows its code-change hint instead of none.
