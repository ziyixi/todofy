# Daily doc upkeep: first scheduled runs

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: docs
Check: owner: confirm scheduled daily doc-upkeep run opens and merges clean doc PR

## Remaining

1. The daily scheduled Claude run (03:43 Pacific) follows [docs/doc-upkeep.md](../../../docs/doc-upkeep.md): with no new
   commit on either `main` since its last check it ends without a branch or pull request.
2. After new commits it lands one public pull request (and a private one when private documents drifted) whose squash
   commit ends with the `Doc-Upkeep:` trailer, merged by the run once `CI gate` is green.
3. Its state file names the range ends it checked, so the next run starts after them.
4. The front page: while Antigravity's rewrite of `README.md` has not landed the runs leave it alone; the first run
   after it lands records it as the reference and keeps it current in its style
   ([the front page](../../../docs/doc-upkeep.md#the-front-page)).

Archive this file once 1 to 4 are observed.

## Disposition

Merged upkeep commits carry the agreed trailer. The schedule described above has been superseded by the Codex workflow in #887. The current instructions are in docs/doc-upkeep.md.
