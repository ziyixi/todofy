# Last release record kept in the root HANDOFF

Branch: none
Status: merged
Archived: 2026-12-03

The root [HANDOFF](../../../HANDOFF.md) became a static page on 2026-12-03; its current-work and follow-up entries
moved to `Branch: none` follow-up files in [handoff/](../../../handoff/), except the private application's, which
stay in its own `private/HANDOFF.md`. This file keeps, verbatim, the root's last release record and its CI note. From
now on the latest verified release is the newest `main` commit whose `CI gate` and same-SHA
`Personal cloud reconcile` both passed ([CI/CD](../../ci-cd.md#workflows-at-a-glance)).

## Latest verified release

Main `6028edb0` (#225: Newsletter Content Config retries its GitHub reads on 5xx; the Tasks jobs runtime test freezes
only Node's `Date`) passed `CI gate` and same-SHA `Personal cloud reconcile`; it published nothing. Before it, `8e85a867`
(#222: Personal MCP's three Access applications keep a refresh token for a year; Infra apply `update=3`, then a `check`
reconcile `in_sync` with 65 objects; [December 3 archive](../handoff-2026-12-03.md)) passed both after the
apply, and #221 pinned the owner-approved
private policy (Home and private releases green); the owner raised Agent mode to 允许 T1 on Home.
Earlier releases are recorded in the [December 2 archive](../handoff-2026-12-02.md), [December 1 archive](../handoff-2026-12-01.md), [November 29 archive](../handoff-2026-11-29.md), [November 27 archive](../handoff-2026-11-27.md), [November 25 archive](../handoff-2026-11-25.md), [November 24 archive](../handoff-2026-11-24.md), and [November 15 archive](../handoff-2026-11-15.md).

Shared Worker receipt recovery (`7ef001fe`) adds fixed failure stages, exact committed-result readback and a guarded receipt-only path without application redeployment. Earlier release archives live in [November 2](../handoff-2026-11-02.md), [November 1](../handoff-2026-11-01.md#shared-storage), [October 31](../handoff-2026-10-31.md), and [October 30](../handoff-2026-10-30.md).

## Between the releases

Between #222 and #225, #223 pinned the private operations prompts for Duet (its owner steps continue as the
`ops-owner-steps` follow-up) and #224 pinned part 1 of the private application's data-quality noise fixes. The root
recorded #224 as a follow-up:

> Private application data-quality noise, part 1 (pinned 2026-12-03): its quality ledger closes findings a later run
> proves gone and its console separates what the weekly gate already admits. Verify on the next daily quality reports;
> part 2 follows (private/HANDOFF.md).

That check and part 2 are private application work, so they continue only in `private/HANDOFF.md` and have no public
handoff file. After #225, #226 landed the CI reliability work of branch `claude/project-thread-gvj3gz`; its check
continues as the `ci-github-read-retries` follow-up.

## Private source in public CI

`Private Bazel` streams build/test logs directly, shares single-pass planned target lists across shards via artifact,
and caches non-secret Bazel repository/action state on `main` while keeping release/infra credentials isolated in
protected workflows. Scheduled reconcile compares live private sources against the pinned gitlink (or its newest
settled release). [CI/CD](../../ci-cd.md#private-checks) describes both.
