# Read Mac workflow inputs with either Bash version

Branch: codex/mac-input-paths
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

Use a line-by-line read for the Tasks Mac workflow's pathspec array. Keep the path filters, release comparison and
unrelated catalog shortcut unchanged.

## Evidence

On macOS the initial `//.github/scripts:audit_test` failed the three catalog filter cases with exit 127. After
the change none of those cases failed. The separate Access probe cases still failed in the same suite on Bash 3.2.
The two fixes have separate pull requests and a combined local check. All original assertions remain.

## After release

Check the native workflow on the branch and main, and the full audit after the companion probe change lands.
