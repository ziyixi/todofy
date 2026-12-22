# Newsletter delivery and retrieval

Branch: none
Status: follow-up
Updated: 2026-12-21
Area: newsletter, todofy, platform
Check: owner: check a natural edition

## Delivery

- Confirm healthy journal mode on Home, zero unknown Notion outcomes and Notion backup off in the console.
  Check for the edition and its materials in the notes archive without a Notion write.
- Check for `reader_feedback` in inputs frozen after feedback was added.

## Retrieval

On a natural run, check the mapped node item budgets, must-know candidates and early reference-page notices.
Keep Law and crime and International relations in the reference. Verify Nature and Nature Machine Intelligence
results follow the [configured ISSNs and abstract filter](../newsletter/docs/content-config.md#研究员订阅源).

## Manifests made from app.toml

- The first daily edition after the release arrives once, and Fleet shows engine, config sync and daily job ready.
- Port 8765 is no longer used on the host. Once that is on `main`, take it out of `hostPorts` in
  `platform/k3s/admission/policy.yaml` and out of `RETIRING` in `platform/checks/admission_cases.py` together.
