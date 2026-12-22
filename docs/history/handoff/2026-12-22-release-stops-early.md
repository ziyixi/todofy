# A release that cannot start ends early

Branch: claude/release-stops-early-1797955485
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## What happened

On 12-22 the Codex gateway's new version ended at its start (see 2026-12-22-gateway-port-name.md). Its Deploy waited the
full 50 minutes that a draining Pod may need, and every other release waits for the Deploy before it. The next Deploy
then released the same commit again at once: the first retry comes an hour after a failure, less ten minutes, and that
hour was counted from the start of the run, of which the wait had used 52 minutes. The repaired version was held for
another 50 minutes.

## What changed

- The status program reports a Pod whose program has ended again and does not run as `stopped`; it said `starting`, as
  for a Pod on its way. A Pod that is being deleted stays `starting`. Nothing but the release tools tells the two apart:
  Home and Fleet ask for `running`.
- `tools/flux-release/observe.py` fails with `RELEASE_DOES_NOT_START` when the release's own Pod still ends five minutes
  after it first did. One end followed by a slow start is waited for as before.
- `tools/deploy-state/desired.py` counts the hours until a retry from the end of the failed run.

## Checked

The new cases in `platform/go/status`, `tools/flux-release/tests/test_observe.py` and
`tools/deploy-state/tests/test_desired.py`.
