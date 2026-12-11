# Ops guardrails: fix-run gate, late check-ins, repository tool limits and brief coverage

Branch: claude/project-thread-ni06l6
Status: merged
Archived: 2026-12-11

## Done

- `private-check.yml`: a fix run's branch is judged by the fix gate of the private revision its merge base pins
  (checked out as `.private-baseline` when the branch moves the pin); a `claude/ops-fix-*` branch fails when no gate
  is available. `test_bazel_ci.py` covers both pins; `docs/ci-cd.md` says so.
- Home (`guardrails/gate.ts`, `guardrails/conditions.ts`, `ops-calls.ts`): a lone check-in outside an ops-round window
  is refused and audited; a second one within a day opens the out-of-window item and lowers the agent mode.
  `readOverview` serves the round's instructions only inside an ops-round window. `dashboard/docs/design.md` updated.
- `.claude/settings.json`: repository sessions deny the account connector tools they never use (both ops connections'
  round and owner tools, the personal connector, mail sending and file sharing); `test_claude_settings.py` keeps the
  list and that the fix run's two tools stay allowed.
- Brief: `infra-changes.ts` also lists merges that touch the private pin, the release recipe, cloud config and the
  mailbox app (`ops_agent.proto` `areas` widened, `max_items` 8). `github-actions.ts` lists the repository's workflows
  every 6 hours and raises `actions_workflow_disabled` while a workflow Home expects enabled is disabled or gone
  (label and guidance in the web app).
- `connection-renewal.ts`: the brief's `renewal_due` lists the connections the ops policy dates whose grant nears its
  end, and Home raises its own `connection_renewal` warning until the policy dates a newer grant.

## Next

- Release: the proto change widens what personal-mcp accepts, so personal-mcp deploys before Home (CI's order). The
  parent PR pins private commits already on the private `main`.
- Live checks: `handoff/ops-guardrails-acceptance.md`.
- A Home control that records a reconnected connection's date, instead of a policy edit.
