# A batch submission that can be repeated

Branch: claude/project-thread-smqolc
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `CreateBatchRequest.batch_id` (`proto/modelrouter/inference/v1/inference.proto`): a caller names its batch with a UUID
  it keeps before it submits. When the answer is lost it reads `batches/{batch_id}`, or submits again and gets the same
  batch, paid once. Before this, a caller without the answer could only submit the same entries again while the first
  batch ran on and was billed.
- Model Router answers a repeated ID before any budget check, refuses it for another caller, model or entry count
  (`BATCH_EXISTS`), stops the second of two submissions that ran at the same time, and keeps the batch of a caller that
  left if the caller had named it. Without an ID nothing changes, so the present callers go on as they are.
- Two gaps stay, written in [the design](../../../model-router/docs/design.md): the provider's own answer getting lost on
  its way to the Router, and the platform cutting the Router off before the row is in D1.

## Not in this change

- The private callers do not send an ID yet; each does so in its own change.
- This branch had carried the sample of a declared AI feature (commit `44ec9621`). It comes back on the same branch once
  the service framework's plugin interface is on main.

## Checks

- `//model-router/worker:check`, `//proto:check` and `//proto/tools:api_lint_test`: 73 of 73 targets passed locally. The
  Router's runtime tests cover a repeated submission, two at the same time and a caller that left.
- After the release: Model Router's deployed version is the merged commit's or newer, and the next private batch of a
  caller without an ID still ends as before.
