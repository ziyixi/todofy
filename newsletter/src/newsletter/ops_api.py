"""The two operations Home may still call, both of which are off.

They settled uncertain writes to a Notion workspace, which Newsletter stopped
writing to on 2026-12-09. The deployment daemon calls them with the operations
token, which is neither the editor, send nor monitor identity, and reports
``notion_disabled`` to Home. They read and change nothing.
"""

import secrets

import fastapi
import fastapi.responses as responses

# The operations the deployment daemon calls by the same ids (platform.ops.v1;
# app.toml [[operations]], which tests/test_op_catalog_declared.py holds
# equal), and each one's route.
OPERATIONS = {
    "newsletter_notion_reconcile": "/internal/ops/notion/reconcile",
    "newsletter_notion_retry": "/internal/ops/notion/retry",
}


def register(app: fastapi.FastAPI, token: str) -> None:
    """Register the two operations; no other route."""

    async def authenticate(request: fastapi.Request) -> None:
        header = request.headers.get("authorization", "")
        candidate = header[7:] if header.startswith("Bearer ") else ""
        if not token or not secrets.compare_digest(
            candidate.encode(), token.encode()
        ):
            raise fastapi.HTTPException(401, "Valid ops token required")

    async def disabled() -> responses.JSONResponse:
        return responses.JSONResponse(
            {"error": "notion_disabled"}, status_code=409
        )

    for op_id, path in OPERATIONS.items():
        app.add_api_route(
            path,
            disabled,
            methods=["POST"],
            name=op_id,
            dependencies=[fastapi.Depends(authenticate)],
        )
