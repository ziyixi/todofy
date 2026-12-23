# Preserve the probe arguments on the system Bash

Branch: codex/probe-options
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

## Done

Bash 3.2 treats the expansion of the empty resolver array as unbound under nounset. Begin with the existing
curl flags and append the resolver only when needed. Keep the strict login, host, retry and protocol checks.

## Evidence

The unmodified Access probe tests could not observe the first request. The same tests passed with this change,
leaving only the separate Tasks Mac pathspec failures. With both fixes, all four audit shards, the eleven
cloud release tests and the handoff test passed locally with cached test results disabled.

## After release

Check the ordinary canary and recipe checks. The probe is exercised on the canary, and no deployed content changes.
