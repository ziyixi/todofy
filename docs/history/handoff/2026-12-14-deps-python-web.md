# FastAPI 0.167 and Uvicorn 0.56

Branch: claude/deps-python-web-2026-12-14
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- Weekly dependency run, dashboard 0.x minors: root uv constraint pins `fastapi` 0.141.1 → 0.167.0 and `uvicorn`
  0.52.4 → 0.56.0, `uv lock` with uv 0.13.4 (FastAPI now depends on `opentelemetry-api`; its exporter setup is
  opt-in since 0.143).
- Release notes checked: FastAPI's breaking changes in 0.143–0.162 are about form/file/query defaults, removed
  `openapi_prefix`/`**extra` and Python 3.10; the VPS services (Newsletter, the Codex gateway, the platform status
  daemon) and the private collector use none of `Form`, `File`, `Query`, `Header`, `Body` or `root_path`. Uvicorn
  0.55–0.56 only changes HTTP/2, access-log targets and `--uds` cleanup, none of which the services use.
