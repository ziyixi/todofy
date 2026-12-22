# Let any personal assistant take over

Branch: claude/project-thread-pqdzgf
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner (2026-12-22) wants the personal assistant replaceable: one common pattern, a guide, and a change in one
sentence. [Changing the assistant](../../../personal-mcp/docs/assistant-switch.md) is the design and the guide.

## Done

- Personal MCP tells the assistants apart by the name their client gives in the MCP envelope, keeps which one is in
  charge, and tells another one's scheduled runs to stop, the operations round before it reaches Home.
- `assistant_setup`, `assistant_check` and `assistant_take_over` hand everything to a new assistant;
  `schedule_text_get` and `schedule_text_set` keep what each scheduled task does, handed to a run as `work`.
- One skill file with a version its test computes; the second copy is gone. Backup schema 12.
- Product names replaced in the pages and documents outside Home.

## After merging

- Read from the real connections which names the clients give (`assistant_check`, `clients`); the vendor patterns are in
  `worker/src/assistants.ts`. Then put the assistant in use in charge once.
- Until a task's text is stored the assistant's own prompt says what to do, as before: storing them needs the owner's
  yes, because some name accounts.
- Home's texts that still name a product, the application's catalog description and a line that shows who is in charge
  wait for the redesign's branch.
