"""Operations on Newsletter's own Notion replica, for one machine identity.

The deployment daemon calls these with the operations token, which is neither
the editor, send nor monitor identity. They take no parameters: the engine
decides from its stable sync keys (notion_sync.NotionSync.settle_unknown).
They never send, never retry a delivery and never touch packets or workflow
attempts; a closed deployment gate refuses them like other new work.
"""

from collections.abc import Awaitable, Callable
import secrets
from typing import cast

import fastapi
import fastapi.responses as responses

import newsletter.notion_sync as notion_sync

# The operations the deployment daemon calls by the same ids (platform.ops.v1;
# app.toml [[operations]], which tests/test_op_catalog_declared.py holds
# equal): each one's route, and whether a write the read shows absent goes back
# to the consumer at once (the forced retry) or stays unknown (the read-back).
OPERATIONS = {
    "newsletter_notion_reconcile": ("/internal/ops/notion/reconcile", False),
    "newsletter_notion_retry": ("/internal/ops/notion/retry", True),
}


def register(app: fastapi.FastAPI, token: str) -> None:
    """Register the read-back reconcile and the forced retry; no other route."""

    async def authenticate(request: fastapi.Request) -> None:
        header = request.headers.get("authorization", "")
        candidate = header[7:] if header.startswith("Bearer ") else ""
        if not token or not secrets.compare_digest(
            candidate.encode(), token.encode()
        ):
            raise fastapi.HTTPException(401, "Valid ops token required")

    async def settle(
        request: fastapi.Request, *, retry_absent: bool
    ) -> responses.JSONResponse:
        if (
            request.headers.get("content-length", "0") != "0"
            or "transfer-encoding" in request.headers
        ):
            raise fastapi.HTTPException(400, "Operations take no body")
        sync = cast(
            notion_sync.NotionSync | None,
            getattr(app.state, "notion_sync", None),
        )
        if sync is None:
            return responses.JSONResponse(
                {"error": "notion_disabled"}, status_code=409
            )
        return responses.JSONResponse(
            await sync.settle_unknown(retry_absent=retry_absent)
        )

    def operation(
        retry_absent: bool,
    ) -> Callable[[fastapi.Request], Awaitable[responses.JSONResponse]]:
        async def run(request: fastapi.Request) -> responses.JSONResponse:
            return await settle(request, retry_absent=retry_absent)

        return run

    for op_id, (path, retry_absent) in OPERATIONS.items():
        app.add_api_route(
            path,
            operation(retry_absent),
            methods=["POST"],
            name=op_id,
            dependencies=[fastapi.Depends(authenticate)],
        )
