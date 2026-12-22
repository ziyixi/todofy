# No Worker holds a retired secret any more

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

- **Seen on main, 2026-12-22 18:50–19:05Z:** the release preflight of every Worker named in `RETIRED_SECRETS`
  (`tools/cloud-release/control.py`) reported all of its retired names as gone (`RETIRED_SECRETS_GONE`, names only).
- **Done:** the table is empty, so a secret under one of those names is drift again. Mailsort's configuration and its
  local example no longer mention a model key. No secret was deleted.
- **Left as it is:** `tools/cloud-config/worker-secrets.mjs` and `tools/cloud-bootstrap/github_secrets.py` still drop
  the old names from an older secret map; whether a map holds one is not visible without opening it.
