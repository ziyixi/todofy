# Private notebooks install the locked Python environment

Branch: claude/project-thread-ysef6h
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `pyproject.toml` has a dependency group `notebook`, the private notebooks' training environment, locked in
  `uv.lock` with uv 0.13.14 (`MODULE.bazel.lock` unchanged). [Dependency management](../../dependencies.md)
  describes it.
- The private submodule pin moves to the commit that installs that environment at the start of every hosted notebook
  run and runs each stage in it; details and evidence are in the private repository's own handoff.

## Merge order

The private PR merged first; the pin moved to its merge commit before this branch merged. The live probe on the
hosted accelerator is a follow-up in the private repository's own handoff.
