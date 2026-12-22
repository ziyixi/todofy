# Let Newsletter finish its step before its Pod stops

Branch: claude/project-thread-6kii5b
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

- `newsletter admin drain stop`, which the Deployment runs as its `preStop` hook: close admission, wait for the running
  step (at most 1680 s), then let the Pod exit. The next process reopens the gate its predecessor closed for that.
- A gate a release, a pause or a host converge holds is left alone, so the release daemon's own drain works as before.

This is what lets Flux replace the Newsletter Pod without a release client that drains it first
([flux-vps-releases](../../../handoff/flux-vps-releases.md)).

## Evidence

Synthetic tests of the wait, the foreign gate, the lost activity and the restart, and one run of the real image: `stop`
closed admission in under two seconds with nothing running, and the restarted container accepted work again.

## After release

After the first Pod replacement that follows this one, Newsletter's admission reads `active` without anyone resuming it.
