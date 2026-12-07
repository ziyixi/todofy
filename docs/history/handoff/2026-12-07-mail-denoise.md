# Mail inbox de-noise: needs-action briefs, auto-dismiss, assistant batch dismissal

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-07

## Done

- Why: the owner's Mail inbox held about 200 pending mail, most of it receipts, notices and promotions whose brief
  already said "无需操作"; Duet had no way to tell them apart or to clear them without deleting summaries.
- Todofy (`core/mailbox.needs_action`, `core/sql/mailbox.no_action`): a mail needs no action exactly when its stored
  brief ends with a `NO_ACTION` phrase (`无需操作`, `无需处理`, `无需行动`, `仅供阅读`, `No action needed`,
  `No action required`) after trailing `。.!！` or spaces. Python and the D1 GLOB/rtrim filter agree by construction;
  an empty or missing brief needs action. The summary prompt now asks for "无需操作。" at the end of the first line
  when the mail asks nothing (example four updated, golden refreshed).
- `todofy.mail.v1`: `MailItem.needs_action`, `ListMailItemsRequest.needs_action_only`,
  `MailInbox.needs_action_count`, and `DismissMailItems` (`POST /api/mail/v1/mailItems:dismiss`, 1 to 200 IDs): sets
  `triaged_at` on the pending ones in one batch with the read that names them, keeps summary and ledger, answers the
  rest as kept. A dismissed mail cannot be marked converted.
- Retention tick: pending mail that needs no action is dismissed once its summary is 72 hours old (owner's default,
  2026-12-07), at most 100 per tick; never deleted.
- Gateway: new binding access `triage` (reads plus `DismissMailItems` only). The Personal MCP binds `triage` instead
  of `read`; `mail_list` gains `needs_action_only`, new tool `mail_dismiss` (1 to 50 IDs, explicit owner instruction
  only). Both skill copies describe them. Tasks' fake Mail entry implements the new rpc.
- Design change from the brainstorm doc: the model does not emit a structured `action` field; the brief's ending is
  the marker, so existing summaries benefit at once and no schema change reaches the model call.
- Local checks: Todofy unit tests for mail, prompts, retention and SQL plans (170) pass on host Python; gateway,
  Personal MCP and Tasks tsc, eslint and the touched vitest files (incl. the Personal MCP ops-gate and Tasks mail
  runtime tests) pass; buf lint, buf breaking and api-linter clean. The workerd Mail entry test runs in CI.

## Remaining

- Post-deploy checks are tracked in `handoff/mail-denoise-acceptance.md`.
