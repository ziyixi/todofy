# One shared login and a declared Ops entrypoint

Branch: claude/project-thread-zsgia4
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

First step towards features an application includes instead of writing them. Behaviour stays; an application counts as
moved only when its old code is gone in the same pull request.

## Done

- Login: the component gallery, the Newsletter console, Fleet and Model Router use the owner-app preset of
  `packages/edge-auth` (`createOwnerAppAuth`). `configured` (can these settings verify an owner at all) moved into the
  preset; the four hand-written policies and two copies of `configured` are deleted.
- Health status: `opsEntrypoint` in `packages/ops-kit` is the class behind a declaration. Mailsort, Recall and Watch
  declare their `Ops`; their three classes and `answerOutcome`, which only they needed, are deleted.

## Remaining

On later branches: both as plugins of the service framework (`tools/service-kit`, its own branch), then the other
applications one by one; reminders into Tasks; backup as a declaration over the present backup code.

## Evidence

- Old and new login decisions compared on 2,700 synthetic requests: three key-server states (answers, down, 500), 9
  settings, 20 header and cookie variants and 5 addresses. No different decision, and `configured` the same for all 9
  settings. The only difference is the letter case and surrounding blanks of the owner's name under the local
  development bypass, which none of the four applications shows or stores.
- Every test of the four and the three Workers and of both packages passes locally, the ones in workerd included.
- One rejection differs on paper: when an object itself throws an error whose whole message is an ops-v1 code, the
  declared entrypoint keeps the code, as the other applications' entrypoints always did. Mailsort's and Watch's objects
  answer codes as values and throw no such error.

## After release

The four pages open for the owner, a request without a login is still refused, and Home shows the seven applications as
before.
