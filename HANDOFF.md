# Handoff

Read [AGENTS](AGENTS.md), this page and the handoff files that concern your target, then the target application's
README and rules. Documentation entrypoints are in [docs/README](docs/README.md). This page is static: it changes only
when the handoff process or the operating boundaries change, never for a branch, a release or an owner step.

## Where current work is

- Each in-progress branch keeps one `handoff/<slug>.md` in its own commits, so its notes live on that branch until it
  merges. `python3 tools/handoff/merged.py --list` lists the handoff files of every `origin/*` branch without a checkout.
- Released work that still waits for the owner or for a natural run is a `Branch: none`, `Status: follow-up` file in
  [handoff/](handoff/) on `main` carrying `Area:` and `Check:` headers. Filter active files by target area with
  `python3 tools/handoff/handoff_reap.py --list --area <slug>` instead of loading unrelated follow-ups.
- Finished files move to `docs/history/handoff/<YYYY-MM-DD>-<slug>.md`, in the push that finishes the work: a
  separate archive push costs a whole extra CI run before the merge. A fix after a red run keeps the archive. The
  older dated archives are listed in [History](docs/history.md#archived-handoffs).
- Private application work, operating limits and owner follow-ups are recorded only in the private repository's own
  handoff files, starting from [private/HANDOFF.md](private/HANDOFF.md).
- The latest verified release is the newest `main` commit whose `CI gate` and same-SHA `Personal cloud reconcile`
  both passed ([CI/CD](docs/ci-cd.md#workflows-at-a-glance)). It is read from Actions, not recorded here.

## File format

```text
# <What the branch does, in generic words>

Branch: <branch name, or none for a follow-up>
Status: in-progress | blocked | ready-to-merge | follow-up
Updated: <YYYY-MM-DD>
Area: <comma-separated lowercase slugs; required for follow-up>
Check: <actions: <wf> since=YYYY-MM-DD | healthz: https://... | file-absent: <path> | owner: <action>; required for follow-up>

## Done
## Remaining
## Merge order
## Evidence
## After release
```

The slug is up to six lowercase words joined by hyphens (48 characters with `.md`), in generic words. The header
lines come before the first section; a file is at most 8 KB. `Branch: none` goes only with `Status: follow-up`, and
`main` is never a handoff branch. Archives keep the header with `Status: merged` or `abandoned` and add
`Archived: <YYYY-MM-DD>`, the date in their name. `//handoff:check` enforces this together with the privacy rules of
[AGENTS](AGENTS.md): no private application names, personal emails, 32-hex IDs, links into `private/` other than its
HANDOFF, Actions run links or Worker version IDs.

## Lifecycle

1. **Start:** the branch's first commit adds `handoff/<slug>.md` with `Status: in-progress`. Push early; branch CI
   never deploys.
2. **Work:** edit only your own branch's file, or a `Branch: none` follow-up you act on, and record real evidence.
   On branch pushes the Changes job refuses a changed file that names another branch, and any file that names a
   branch already merged into or deleted from `origin`.
3. **Merge:** the last commit before merging moves the file to `docs/history/handoff/<YYYY-MM-DD>-<slug>.md` with
   `Status: merged`; what still waits for the owner or a natural run becomes a new `Branch: none` follow-up. A slug
   is used once: an active file whose slug is already archived fails the check.
4. **Abandon:** archive the file the same way with `Status: abandoned` and say why.
5. **Close a follow-up:** archive it the same way once it is done; weekly [doc upkeep](docs/doc-upkeep.md) runs
   `python3 tools/handoff/handoff_reap.py --apply` to archive `Branch: none` follow-ups whose machine probe is satisfied
   while leaving `owner:` items untouched.

## Operating boundaries

The repository introduction is available in [Chinese](README.md) and [English](README.en.md), with matching application and documentation links. Its editorial update is recorded in the [October 30 archive](docs/history/handoff-2026-10-30.md#repository-introduction).

The [architecture](docs/architecture.md), [CI/CD](docs/ci-cd.md), [Bazel](docs/bazel.md), [resource catalog](docs/service-catalog.md) and [rebuild](docs/rebuild.md) guides are current entrypoints. Application runbooks own recovery and runtime semantics.

The dated [old-client compatibility windows](docs/history.md#owner-api-compatibility) closed and were removed on 2026-12-11. Keep frozen webhook/schema bytes, resource identities and database migrations. Dates do not authorize automatic data deletion or early route removal.
