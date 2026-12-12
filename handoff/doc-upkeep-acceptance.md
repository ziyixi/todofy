# Daily doc upkeep: first scheduled runs

Branch: none
Status: follow-up
Updated: 2026-12-12

## Remaining

1. The daily scheduled Claude run (03:43 Pacific) follows [docs/doc-upkeep.md](../docs/doc-upkeep.md): with no new
   commit on either `main` since its last check it ends without a branch or pull request.
2. After new commits it lands one public pull request (and a private one when private documents drifted) whose squash
   commit ends with the `Doc-Upkeep:` trailer, merged by the run once `CI gate` is green.
3. Its state file names the range ends it checked, so the next run starts after them.

Archive this file once 1 to 3 are observed.
