# Private notebooks install the locked Python environment

Branch: claude/project-thread-ysef6h
Status: in-progress
Updated: 2026-12-15

## Done

- `pyproject.toml` has a dependency group `notebook`, the private notebooks' training environment, locked in
  `uv.lock` with uv 0.13.14 (`MODULE.bazel.lock` unchanged). [Dependency management](../docs/dependencies.md)
  describes it.
- The private submodule pin moves to the commit that installs that environment at the start of every hosted notebook
  run and runs each stage in it; details and evidence are in the private repository's own handoff.

## Left

- Merge the private PR first, move the pin to its merge commit, then merge this branch.
- A live probe on the hosted accelerator, recorded in the private handoff.

## Merge order

Private PR, then this one.
