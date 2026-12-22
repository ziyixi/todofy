# An answer that trickles in keeps nobody waiting

Branch: claude/project-thread-rvq9co
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Why

The book converter once hung for 13 minutes with a book in hand: its HTTP client's timeout counted anew from every piece
of an answer that dripped. No fault test could show that, and other services had the same gap. Separately, the reconcile
after a merge that adds a VPS service waited 35 minutes for a workload that had never been released.

## Done

- `trickle(action)` in `tools/service-kit/testing`: a dependency answers at once, then a byte at a time and never ends.
  It works for hosts and bindings, on Cloudflare's runtime and on workerd by itself ([service kit](../../service-kit.md)).
- Total limits, each with a fault or unit test that lets an answer trickle:
  - `packages/worker-kit`: `limited(…)` and `outbound(…)` cover the body of a `fetch`, not only its first byte.
  - Storage: every JSON answer of Dropbox is read within the call's 30 seconds, and a file Storage reads for itself has
    30 seconds plus a second for each 100 KB. What a client downloads still goes straight through.
  - Model Router: opening and closing a context of the Codex gateway, and the gateway's answers.
  - `packages/py-access` (Codex gateway, Newsletter): the login keys arrive within 5 seconds in all.
  - Newsletter: one download of the pushed settings ends after 120 seconds.
  - The entry for programs: an app has its 60 seconds for the whole answer; a file that is answered may take longer.
- `books-convert` and `personal-mcp` already kept their limits; their fault tests now show it.
- `tools/flux-release:compare` does not wait for a workload that `deploy-state` has never released and that is not there:
  it prints `VPS_WORKLOAD_UNRELEASED <key>` and the reconcile goes on. One that was released before is still waited for,
  and still fails when it does not settle.

## Checks after the merge

- The Workers of worker-kit's users, the Newsletter's and the Codex gateway's image release as usual.
- The reconcile of the merged commit passes with its new step `Read the release records`.
