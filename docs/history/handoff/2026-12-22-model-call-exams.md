# Exams for the model calls

Branch: claude/project-thread-3zkmvi
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: ci, model-router, mailsort, todofy, newsletter

## Done

- `tools/evals/`: one command sits a feature's exam with another model, effort or prompt and says whether it got better.
  It is run by hand: no CI job and no schedule asks a model. A paid sitting prints its price and needs `--yes`.
- The questions and keys are in the private repository, whose own handoff file has the sets and their results.

## Merge order

This public part first, without a pin: the private tests load `//tools/evals`. Then the private pull request with the same
branch name and its pin.

## Evidence

- `//tools/evals:check` passes; its tests answer with fakes and ask no model.
- Every set was sat once by hand on 2026-12-22, with production's model or its successor, and passes its line.
