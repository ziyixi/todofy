# Handoff

Read [AGENTS](AGENTS.md), this page and the notes that concern your target, then the target application's README and
rules. Documentation entrypoints are in [docs/README](docs/README.md). This page is static: it changes only when the
process or the operating boundaries change, never for a branch, a release or an owner step.

## Where current work is

- **Who does what** is in [the progress document](#the-progress-document): one section for each piece of work, with how
  far it is, the next step and what blocks it.
- **Work in progress is an open pull request.** Push early and open it at the first push, as a draft while it is not
  ready to merge. Its description says what the change does, what is done, what is left, the merge order if there is
  one, what was checked and what to look at after the release, so that somebody without the chat can go on. After the
  merge it stays the record. No file repeats it.
- **What stays open after a merge** is a note in [handoff/](handoff/): something only the owner can do, a natural run
  still to be seen, or work left out on purpose. `python3 tools/handoff/handoff_reap.py --list --area <slug>` lists
  the notes on one area.
- Private application work, operating limits and owner steps are recorded only in the private repository: its own notes,
  its pull requests and the progress document, starting from [private/HANDOFF.md](private/HANDOFF.md).
- The latest verified release is the newest `main` commit whose `CI gate` and same-SHA `Personal cloud reconcile`
  both passed ([CI/CD](docs/ci-cd.md#workflows-at-a-glance)). It is read from Actions, not recorded here.

## The progress document

`TRACKING.md` on the branch `tracking` of the private repository, kept by every agent, each only its own section. Read it
before you start, and change your section when you start, open or merge a pull request, are blocked, or stop; take it out
when the work is done. A scheduled run, or work that one small pull request finishes, needs no section. An empty
`private/` must be filled first, because git would otherwise work on this public repository:

```sh
[ -e private/.git ] || git submodule update --init private
git -C private fetch origin tracking
git -C private show FETCH_HEAD:track.py > /tmp/track.py
python3 /tmp/track.py private show
```

`track.py` needs Python 3.10 or newer (macOS's own is older); its docstring lists the commands. It pushes
by itself, without a pull request: the owner agreed on 2026-12-25 that every agent pushes to this one branch. Never edit
the whole file by hand: that overwrites what others wrote. A step, a log or a private name that a pull request here may
not carry can stand there, a secret or the owner's private matters never.

## A note

```text
# <What is still open, in generic words>

Updated: <YYYY-MM-DD>
Area: <comma-separated lowercase slugs>
Check: <actions: <workflow> since=YYYY-MM-DD | healthz: https://... | file-absent: <path> | agent: <look> | owner: <step>>

## Remaining
```

The slug is up to six lowercase words joined by hyphens (48 characters with `.md`), in generic words. The header
lines come before the first section; a note is at most 8 KB and says how to see that it is done. `Check:` is a probe
that a program can try, `agent:` with what an agent looks at or does, or `owner:` with the smallest step that only the
owner can take. `grep -h '^Check: owner:' handoff/*.md` is the owner's list, so keep it short. `//handoff:check`
enforces the format together with the privacy rules of [AGENTS](AGENTS.md): no private application names, personal
emails, 32-hex IDs, links into `private/` other than its HANDOFF, Actions run links or Worker version IDs.

Write a note only when something really stays open, in the pull request that leaves it open. Whoever finds it done
deletes it and says in that pull request what they saw; the weekly [doc upkeep](docs/doc-upkeep.md) deletes those whose
probe passes (`python3 tools/handoff/handoff_reap.py --apply`). Git keeps the deleted files.

## Operating boundaries

The repository introduction is available in [Chinese](README.md) and [English](README.en.md), with matching application and documentation links.

The [architecture](docs/architecture.md), [CI/CD](docs/ci-cd.md), [Bazel](docs/bazel.md), [resource catalog](docs/service-catalog.md) and [rebuild](docs/rebuild.md) guides are current entrypoints. Application runbooks own recovery and runtime semantics.

The dated [old-client compatibility windows](docs/history.md#owner-api-compatibility) closed and were removed on 2026-12-11. Keep frozen webhook/schema bytes, resource identities and database migrations. Dates do not authorize automatic data deletion or early route removal.
