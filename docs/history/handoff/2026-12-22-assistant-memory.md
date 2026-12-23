# A memory for the owner's assistant

Branch: claude/project-thread-vsmugq
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- New app `memory`: one Durable Object with every version of a memory and who wrote it, its own search, a page to read,
  find, edit and bring back, daily backup with a second copy, restore, monitoring and registration.
- Two tools for the assistant, `memory_look` and `memory_save`, declared by the app and served by Personal MCP; the
  notice in the server's instructions and the short part of the skill that say when to use them; the memory's list in every
  answer that starts a scheduled run.
- `tools/assistant`: a tool can say that it is wanted from the start of a conversation (`upfront`) and that it only
  touches the owner's own records (`own_records`).
- `packages/ui-charts`: a name that is too long is cut at the end of a word.
- Storage's status names one counter for each app whose backup it drills, and ops-v1 allows 32 in all: the two sums that
  only repeated them went, which makes room for 18 apps. Memory is the 17th.
- The private pin moves to a commit whose ops policy knows the status code `memory_unread`; it merges just before this.
- [How an assistant finds the memory](../../../memory/docs/experiment.md): ten ways compared on invented memories.

## Evidence

- The app's unit, runtime, page and fault tests, and Personal MCP's, passed on this branch; the pull request's `CI gate`
  has the rest. Nothing was deployed from the branch.

## Remaining

[The follow-up](../../../handoff/memory-first-release.md) has what waits for the release, and moving the agreements.
