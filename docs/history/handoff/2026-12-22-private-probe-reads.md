# Private component pin: shared probe reads

Branch: claude/project-thread-p27af4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Work

Second half of [requests that wait for another request's promise](2026-12-21-cross-request-waits.md): the pin takes in the
paired private change, which stops a private Worker's public probe from waiting on another request. No public code
changes. Details and evidence are in the private handoff archive.
