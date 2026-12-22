# The clean VPS drill in the CI gate

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The Codex gateway was down for almost two hours on 2026-12-22 because of a variable only a cluster sets. The drill that
starts every VPS service in a new cluster would have shown it, but it was a workflow beside CI that no merge waited for.

- `ci.yml` calls `vps-drill.yml` on a branch push that changes a VPS image (by CI's own plan) or a path the drill runs
  for on `main`, and `CI gate` requires it. `.github/scripts/vps_drill_needed.py` decides; `plan.py` writes
  `unproven_releases`, the affected releases a green commit of the branch did not hold yet.
- A run that broke off without judging the commit is tried once more on fresh machines and leaves a warning; a commit a
  check refused is not (`tools/vps-bootstrap/drill/verdict.py`).
- `main` keeps the drill as its own workflow: neither CI nor Deploy waits for it.
- Secrets no code reads any more are one table, `RETIRED_SECRETS` in `tools/cloud-release/control.py`. Every release
  comparison names the ones its Worker no longer holds (`RETIRED_SECRETS_GONE`), names only.

After the merge: main's `Recipe check` jobs compare every Worker and name the retired secrets that are gone; those leave
the table in a change of their own. No secret is deleted.
