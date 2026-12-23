# The assistant's memory after its first release

Branch: none
Status: follow-up
Updated: 2026-12-22
Area: memory, personal-mcp, dashboard, newsletter
Check: owner: none; an agent reads a memory back through `memory_look` in a new conversation

## Remaining

1. The first release makes the Access application and the Durable Object. Record both after it: the audience in
   `config/resources.toml`, `memory/wrangler.toml` and `dashboard/worker/src/resource-identities.ts`, the app's id in
   `config/resources.toml` and `infra/ids.tf`, the namespace in `config/resources.toml`. Then turn the guard in
   `memory/deploy/deploy-vars.mjs` from `'zeros'` to `'strict'` and empty `FIRST_DEPLOY_PENDING` in
   `tools/service-catalog/inventory.py`.
2. Move the agreements that Personal MCP keeps into the memory with `memory_save`, then remove the second place: the four
   agreement tools with their tables, Home's page for them, their part of `assistant.records.v1`, and the newsletter's
   reading of them, which goes over to the memories marked for it.

## After release

- `memory_look` and `memory_save` answer on the assistant's connection, and a scheduled run's start carries `memory`. Only
  a conversation that connects after the release sees the two tools.
- The first daily backup and its copy: no `backup_stale` or `second_copy_stale` on Home after four days, and the app in
  Storage's next monthly drill.
- The search exam (`memory/worker/test/fixtures/search-exam.json`) holds on invented texts. When the assistant misses a
  real memory, add the words of that occasion to its cues first; change the search only with an exam that shows the miss.
