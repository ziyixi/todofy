"""Content-free process and deployment health for one read-only identity."""

from collections.abc import Callable
import pathlib
import secrets
import sqlite3
import time
from typing import cast

import fastapi
import fastapi.responses as responses

import newsletter.content_config as content_config
import newsletter.monitoring_status as monitoring
import newsletter.provenance as provenance
import newsletter.store as storage

_EMPTY_SYNC: dict[str, object] = dict.fromkeys(
    (
        "active_revision",
        "active_digest",
        "wanted_revision",
        "wanted_digest",
        "wanted_commit",
        "pinned_digest",
        "error",
        "last_attempt",
        "last_success",
    )
)


def config_observation(
    root: pathlib.Path | None,
    store: storage.Store | None = None,
    *,
    db: sqlite3.Connection | None = None,
) -> dict[str, object] | None:
    """Content-free version and source of the configuration in effect."""
    if root is None:
        return None
    try:
        loaded = content_config.load_with_fallback(
            root, store=store, db=db, log=False
        )
    except content_config.ContentConfigError:
        return {
            "version": 1,
            "source": "unavailable",
            "revision": None,
            "digest": None,
            "error": "CONFIG_UNAVAILABLE",
        }
    return {
        "version": 1,
        "source": loaded.source,
        "revision": loaded.snapshot["revision"],
        "digest": loaded.snapshot["digest"],
        "error": (
            "CONFIG_FALLBACK_ACTIVE" if loaded.source == "fallback" else None
        ),
    }


def config_status(
    root: pathlib.Path | None,
    store: storage.Store | None = None,
    *,
    db: sqlite3.Connection | None = None,
    now: float | None = None,
) -> dict[str, object] | None:
    """The content configuration's identities and source state, validated.

    The one reading of the configuration's status: this endpoint reports it to
    Fleet and Home, and the owner console (console_read.py) shows it, so the
    two never disagree. ``error`` is null only when reading the mounted
    ConfigMap; falling back to a prior run's frozen snapshot surfaces
    ``CONFIG_FALLBACK_ACTIVE``.
    """
    observed = config_observation(root, store, db=db)
    if observed is None:
        return None
    checked_at = time.time() if now is None else now
    if observed["source"] == "configmap":
        return {
            **_EMPTY_SYNC,
            "active_revision": observed["revision"],
            "active_digest": observed["digest"],
            "wanted_revision": observed["revision"],
            "wanted_digest": observed["digest"],
            "last_attempt": checked_at,
            "last_success": checked_at,
            "error": None,
        }
    return {
        **_EMPTY_SYNC,
        "active_revision": observed["revision"],
        "active_digest": observed["digest"],
        "last_attempt": checked_at,
        "error": observed["error"],
    }


def register(
    app: fastapi.FastAPI,
    token: str,
    healthy: Callable[[], bool],
    *,
    content_config_dir: pathlib.Path | None = None,
) -> None:
    """Expose safe observations without authority to trigger or approve work."""
    source_sha = provenance.build_sha()
    request_id = provenance.release_request_id()

    async def authenticate(request: fastapi.Request) -> None:
        header = request.headers.get("authorization", "")
        candidate = header[7:] if header.startswith("Bearer ") else ""
        if not token or not secrets.compare_digest(
            candidate.encode(), token.encode()
        ):
            raise fastapi.HTTPException(401, "Valid monitor token required")

    @app.get(
        "/internal/monitoring/status",
        dependencies=[fastapi.Depends(authenticate)],
    )
    async def status() -> responses.JSONResponse:
        database = cast(storage.Store, app.state.store)
        state = database.deployment.status()
        return responses.JSONResponse(
            {
                "version": 2,
                **monitoring.snapshot(database),
                "worker_healthy": healthy(),
                "drain_state": state["state"],
                "queued_count": sum(
                    cast(dict[str, int], state["queued"]).values()
                ),
                "inflight_count": sum(
                    cast(dict[str, int], state["inflight"]).values()
                ),
                "unknown_count": sum(
                    cast(dict[str, int], state["unknown"]).values()
                ),
                "build_source_sha": source_sha,
                "release_request_id": request_id,
                "config_sync": config_status(content_config_dir, database),
            },
            headers={"Cache-Control": "no-store"},
        )

    @app.get(
        "/internal/monitoring/config",
        dependencies=[fastapi.Depends(authenticate)],
    )
    async def config() -> responses.JSONResponse:
        # Separate from /status so strict readers of status are unaffected.
        database = cast(storage.Store, app.state.store)
        observed = config_observation(content_config_dir, database) or {
            "version": 1,
            "source": "unconfigured",
            "revision": None,
            "digest": None,
            "error": None,
        }
        return responses.JSONResponse(
            observed, headers={"Cache-Control": "no-store"}
        )

    @app.get(
        "/internal/monitoring/daily-run",
        dependencies=[fastapi.Depends(authenticate)],
    )
    async def daily_run() -> responses.JSONResponse:
        # Apart from the status: its readers refuse a key they do not know,
        # and the platform would then take the engine as unreachable.
        database = cast(storage.Store, app.state.store)
        return responses.JSONResponse(
            {"version": 1, "run": monitoring.daily_run(database)},
            headers={"Cache-Control": "no-store"},
        )
