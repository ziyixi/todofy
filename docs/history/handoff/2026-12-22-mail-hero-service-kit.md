# Mail Hero on the service kit

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- Mail Hero's build files are the kit's macros (about 2,400 lines to 150), its TypeScript has the repository's strict
  settings, and its login, Origin and CSRF checks, `/health`, error answers and private headers are `ownerService`'s. Its
  own router, Access policy, warm-up and delegated reads are deleted. `mail-hero/cloudflare` is `mail-hero/worker`, like
  every other app's.
- `mail-hero/faults` runs the released Worker, in Cloudflare's runtime and without Cloudflare, while its target, D1, R2,
  Storage, Home or the login's keys are silent, refuse or fail, and while the machine dies during a delivery.
- Found by them: one D1 or R2 call that never returns held the coordinator's alarm, and with it every mail. Each call
  of a binding has a time limit now (`worker/src/dependencies.ts`).
- The kit got what an older app needs: paths before the login (`machine`) and after it (`owner`), its own CSP, a check
  before every handler (`ready`) and its modules' own errors (`refusal`); in the fault tests, `receiveMail`, and a clock
  that also moves the alarms of objects from before a restart.

## What the owner may notice

- A login whose keys cannot be loaded answers "unavailable, try again" (503) and no longer "log in" (401).
- The email of a login matches without regard to case, and a token may be used up to 60 seconds before its `nbf`: what every
  other app does.

## Checks after the merge

- Mail Hero's console opens, `/health` names the released commit, and the next real mail is received, parsed and delivered.
- Home shows Mail Hero without a new item; the next daily snapshot and its second copy finish.
