# Codex SDK 0.179.0

Branch: claude/deps-codex-20261221
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: codex-gateway, dependencies

## Done

- Weekly dependency run, a 0.x minor from the dashboard: `openai-codex` and its bundled CLI 0.178.0 → 0.179.0 in the
  root constraint and `uv.lock`, and the version the gateway's README names (it still said 0.177.3).
- Compared the two wheels: the SDK's own code is identical; only the generated protocol models changed.

## After release

- The gateway image rolls with the next VPS release; its health probe reports `login_state` `ok` after the first turn.
