"""The stop's private route: close admission, with the send identity."""

from collections.abc import Awaitable, Callable
from typing import cast

import fastapi
import fastapi.responses as responses

import newsletter.store as storage


def register(
    app: fastapi.FastAPI,
    authenticate: Callable[[fastapi.Request], Awaitable[None]],
) -> None:
    """Register only this control; no owner UI or provider capabilities."""

    @app.post(
        "/internal/deployment/drain",
        dependencies=[fastapi.Depends(authenticate)],
    )
    async def close() -> responses.JSONResponse:
        """Close admission, or read how far the closing is."""
        store = cast(storage.Store, app.state.store)
        return responses.JSONResponse(store.deployment.close_admission())


async def draining(
    _request: fastapi.Request, _error: Exception
) -> responses.JSONResponse:
    """Refuse new work of a stopping process (drain.DrainError)."""
    return responses.JSONResponse(
        {"error": "deployment_draining"},
        status_code=503,
        headers={"Retry-After": "30"},
    )
