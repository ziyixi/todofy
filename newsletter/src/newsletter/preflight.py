"""Startup checks without generation, projection, or email sending.

Only enabled providers are contacted. Core runtime and configuration failures
stop startup; a temporary outage of the Model Router, Notion or Todofy is
reported as a degraded check: what is ready is still sent and shown meanwhile.
A successful read is not evidence of write permission, future model/tool
availability, or email delivery. Provider responses and credentials never appear
in the returned report or safe failure messages.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import hashlib
import importlib.metadata as importlib_metadata
import importlib.resources as resources
import json
import logging
import pathlib
import re
import sqlite3
import tempfile
from typing import TYPE_CHECKING

import httpx
import model_router_client as models
import ziyixi_protos.newsletter.editorial_pb2 as editorial_pb2

import newsletter.adapters as adapters
import newsletter.charts as charts
import newsletter.content_config as content_config
import newsletter.diagnostics as diagnostics
import newsletter.model_client as model_client
import newsletter.notion_api as notion_api
import newsletter.schema_compat as schema_compat
import newsletter.settings as newsletter_settings
import newsletter.todofy as todofy
import newsletter.types as newsletter_types

if TYPE_CHECKING:
    import newsletter.store as newsletter_store

HTTP_TIMEOUT = 15.0
MODEL_TIMEOUT = 45.0
MAX_RESPONSE_BYTES = 512 * 1024
# The Router's answers that end by themselves; any other is a setting to fix.
_ROUTER_AWAY = {"UNAVAILABLE", "DEADLINE_EXCEEDED", "RESOURCE_EXHAUSTED"}
logger = logging.getLogger(__name__)


class PreflightError(RuntimeError):
    """Stable, secret-free error code that excludes upstream exception text."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


@dataclasses.dataclass(frozen=True)
class PreflightReport:
    """Completed checks and explicit limits of a non-writing startup probe."""

    checks: tuple[str, ...]
    limitations: tuple[str, ...]


def _check_storage(
    settings: newsletter_settings.Settings, store: newsletter_store.Store | None
) -> None:
    directory = settings.data_dir.resolve()
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    # Exercise writes/WAL in the actual mounted directory without touching any
    # newsletter records. Temporary files are closed and removed on every path.
    with (
        tempfile.TemporaryDirectory(
            prefix=".preflight-storage-", dir=directory
        ) as temporary,
        contextlib.closing(
            sqlite3.connect(pathlib.Path(temporary) / "probe.sqlite3")
        ) as probe,
    ):
        if probe.execute("PRAGMA journal_mode=WAL").fetchone() != ("wal",):
            raise PreflightError("STORAGE_WAL_UNAVAILABLE")
        probe.execute("CREATE TABLE probe (value INTEGER NOT NULL)")
        probe.execute("INSERT INTO probe VALUES (1)")
        probe.commit()
        if probe.execute("SELECT value FROM probe").fetchone() != (1,):
            raise PreflightError("STORAGE_WRITE_FAILED")
    if store is not None:
        with store.lock:
            result = store.db.execute("PRAGMA quick_check(1)").fetchall()
        if len(result) != 1 or result[0][0] != "ok":
            raise PreflightError("STORAGE_INTEGRITY_FAILED")


def check_proto_dependency() -> None:
    """Check the installed public wheel without a sibling checkout or protoc."""
    installed = importlib_metadata.distribution("ziyixi-protos")
    module = installed.locate_file("ziyixi_protos/newsletter/editorial_pb2.py")
    if (
        pathlib.Path(editorial_pb2.__file__).resolve()
        != pathlib.Path(str(module)).resolve()
    ):
        raise PreflightError("PROTO_SOURCE_INVALID")
    generated = resources.files("ziyixi_protos.newsletter")
    manifest = json.loads(
        generated.joinpath("provenance.json").read_text(encoding="utf-8")
    )
    if not isinstance(manifest, dict):
        raise PreflightError("PROTO_SOURCE_INVALID")
    expected = {
        "descriptor_sha256": hashlib.sha256(
            editorial_pb2.DESCRIPTOR.serialized_pb
        ).hexdigest(),
        "generated_sha256": hashlib.sha256(
            generated.joinpath("editorial_pb2.py").read_bytes()
        ).hexdigest(),
        "stubs_sha256": hashlib.sha256(
            generated.joinpath("editorial_pb2.pyi").read_bytes()
        ).hexdigest(),
    }
    if any(manifest.get(key) != digest for key, digest in expected.items()):
        raise PreflightError("PROTO_INTEGRITY_FAILED")
    if (
        manifest.get("source_repository") != "https://github.com/ziyixi/protos"
        or manifest.get("source_path") != "proto/newsletter/editorial.proto"
        or not isinstance(manifest.get("source_commit"), str)
        or not re.fullmatch(r"[a-f0-9]{40}", manifest["source_commit"])
        or not isinstance(manifest.get("source_sha256"), str)
        or not re.fullmatch(r"[a-f0-9]{64}", manifest["source_sha256"])
    ):
        raise PreflightError("PROTO_SOURCE_INVALID")
    if manifest.get("package_version") != installed.version:
        raise PreflightError("PROTO_VERSION_MISMATCH")


def _check_resources() -> None:
    check_proto_dependency()
    font = charts.load_font(24)
    glyphs = [bytes(font.getmask(character)) for character in ("中", "文")]
    if not all(any(glyph) for glyph in glyphs) or glyphs[0] == glyphs[1]:
        raise PreflightError("CJK_FONT_UNAVAILABLE")
    # Exercise CJK fonts, FreeType, and PNG encoding without saving a file.
    chart = charts.render_chart_png(
        {
            "kind": "bar",
            "metric": "启动检查",
            "unit": "测试单位",
            "period": "offline",
            "points": [{"label": "测试", "decimal_value": "1"}],
        },
        True,
    )
    if not chart.startswith(b"\x89PNG\r\n\x1a\n"):
        raise PreflightError("RENDERER_UNAVAILABLE")


def _chosen_models(
    settings: newsletter_settings.Settings,
) -> content_config.RunModels:
    """The models the active bundle names; config-sync installs it first."""
    try:
        if settings.content_config_dir is None:
            raise content_config.ContentConfigError()
        return content_config.run_models(
            content_config.load_active(settings.content_config_dir)
        )
    except content_config.ContentConfigError:
        raise PreflightError("CONTENT_CONFIG_UNAVAILABLE") from None


async def _check_model_router(
    settings: newsletter_settings.Settings,
    client: models.ModelClient | None,
) -> None:
    chosen = _chosen_models(settings)
    client = client or model_client.configured_client(settings)
    async with asyncio.timeout(MODEL_TIMEOUT):
        catalog = await client.list_models()
    available = {
        item.id
        for item in catalog.models
        if item.configured and item.kind == "text"
    }
    if not {chosen.model, chosen.writing_model} <= available:
        raise PreflightError("MODEL_UNAVAILABLE")


async def _check_model_router_availability(
    settings: newsletter_settings.Settings,
    client: models.ModelClient | None,
    checks: list[str],
    limitations: list[str],
) -> None:
    try:
        await _check_model_router(settings, client)
    except (models.ModelRouterError, TimeoutError) as exc:
        if (
            isinstance(exc, models.ModelRouterError)
            and exc.code not in _ROUTER_AWAY
        ):
            raise
        logger.warning(
            "Model Router startup check degraded; an edition waits for it or "
            "fails."
        )
        checks.append("model_router_temporarily_unavailable")
        limitations.append(
            "The Model Router is temporarily unavailable; its models were not "
            "checked. A ready edition can still be sent."
        )
    else:
        checks.append("model_router_capabilities")
        limitations.append(
            "Router catalog checks do not execute a model or "
            "verify web-search tools."
        )


async def _get_json(
    url: str,
    *,
    headers: dict[str, str] | None,
    transport: httpx.AsyncBaseTransport | None,
    provider: str,
) -> newsletter_types.Payload:
    async with asyncio.timeout(HTTP_TIMEOUT):
        async with (
            httpx.AsyncClient(
                transport=transport,
                follow_redirects=False,
                trust_env=False,
                timeout=HTTP_TIMEOUT,
                headers={"Accept": "application/json", **(headers or {})},
            ) as client,
            client.stream("GET", url) as response,
        ):
            if response.status_code in {401, 403}:
                raise PreflightError(provider + "_AUTH_FAILED")
            if response.status_code == 429 or 500 <= response.status_code < 600:
                raise PreflightError(provider + "_TEMPORARILY_UNAVAILABLE")
            if response.status_code != 200:
                raise PreflightError(provider + "_UNAVAILABLE")
            if (
                response.headers.get("content-type", "")
                .split(";", 1)[0]
                .strip()
                != "application/json"
            ):
                raise PreflightError(provider + "_INVALID_RESPONSE")
            content = bytearray()
            async for chunk in response.aiter_bytes():
                if len(content) + len(chunk) > MAX_RESPONSE_BYTES:
                    raise PreflightError(provider + "_INVALID_RESPONSE")
                content.extend(chunk)
    try:
        value = json.loads(content)
    except ValueError:
        raise PreflightError(provider + "_INVALID_RESPONSE") from None
    if not isinstance(value, dict):
        raise PreflightError(provider + "_INVALID_RESPONSE")
    return value


async def _check_notion(
    settings: newsletter_settings.Settings,
    transport: httpx.AsyncBaseTransport | None,
) -> None:
    try:
        async with asyncio.timeout(2 * HTTP_TIMEOUT):
            await notion_api.NotionWorkspace(
                settings.notion_token,
                settings.notion_materials_data_source_id,
                settings.notion_editions_data_source_id,
                transport=transport,
            ).validate()
    except adapters.AdapterError as exc:
        codes = {
            "NOTION_UNAVAILABLE": "NOTION_TEMPORARILY_UNAVAILABLE",
            "NOTION_RATE_LIMITED": "NOTION_TEMPORARILY_UNAVAILABLE",
            "NOTION_AUTH_REJECTED": "NOTION_AUTH_FAILED",
            "NOTION_REJECTED": "NOTION_UNAVAILABLE",
            "NOTION_INVALID_RESPONSE": "NOTION_INVALID_RESPONSE",
            "NOTION_SCHEMA_MISSING": "NOTION_SCHEMA_MISSING",
            "NOTION_SCHEMA_MISMATCH": "NOTION_SCHEMA_INVALID",
        }
        raise PreflightError(
            codes.get(exc.code, "NOTION_CHECK_FAILED")
        ) from None


async def _check_todofy(
    settings: newsletter_settings.Settings,
    transport: httpx.AsyncBaseTransport | None,
) -> None:
    origin = todofy.validate_todofy_configuration(
        settings.todofy_base_url,
        settings.todofy_user,
        settings.todofy_password,
    )
    # /health is explicitly unauthenticated and performs no generation. Never
    # probe /summary or /recommendation, both of which may trigger paid work.
    value = await _get_json(
        origin + "/health", headers=None, transport=transport, provider="TODOFY"
    )
    if value.get("service") != "todofy" or value.get("status") != "healthy":
        raise PreflightError("TODOFY_UNHEALTHY")


async def _check_notion_availability(
    settings: newsletter_settings.Settings,
    transport: httpx.AsyncBaseTransport | None,
    checks: list[str],
    limitations: list[str],
) -> None:
    try:
        await _check_notion(settings, transport)
    except PreflightError as exc:
        if exc.code != "NOTION_TEMPORARILY_UNAVAILABLE":
            raise
        checks.append("notion_temporarily_unavailable")
    except (httpx.RequestError, TimeoutError):
        checks.append("notion_temporarily_unavailable")
    else:
        checks.append("notion_dual_data_sources_and_managed_schema")
        limitations.append(
            "Notion read access does not prove Insert content or Update "
            "content "
            "permission; no page or column was created or changed."
        )
    if "notion_temporarily_unavailable" in checks:
        logger.warning(
            "Notion startup check degraded; local evidence remains "
            "authoritative. "
            "Dual-database synchronization may be delayed."
        )
        limitations.append(
            "Notion is temporarily unavailable; local SQLite remains "
            "authoritative. "
            "Dual-database synchronization may be delayed without "
            "blocking email. "
            "No page was created or retried by startup checks."
        )


async def _check_todofy_availability(
    settings: newsletter_settings.Settings,
    transport: httpx.AsyncBaseTransport | None,
    checks: list[str],
    limitations: list[str],
) -> None:
    try:
        await _check_todofy(settings, transport)
    except PreflightError as exc:
        if exc.code != "TODOFY_TEMPORARILY_UNAVAILABLE":
            raise
        checks.append("todofy_temporarily_unavailable")
    except (httpx.RequestError, TimeoutError):
        checks.append("todofy_temporarily_unavailable")
    else:
        checks.append("todofy_public_health_and_configuration")
        limitations.append(
            "Todofy public health does not validate Basic Auth or "
            "downstream summary generation."
        )
    if "todofy_temporarily_unavailable" in checks:
        logger.warning(
            "Todofy startup check degraded; the personal digest may be "
            "unavailable."
        )
        limitations.append(
            "Todofy is temporarily unavailable; the personal digest may be "
            "omitted "
            "without stopping independently prepared news. No summary was "
            "generated."
        )


async def preflight(
    settings: newsletter_settings.Settings,
    *,
    store: newsletter_store.Store | None = None,
    http_transport: httpx.AsyncBaseTransport | None = None,
    model_router: models.ModelClient | None = None,
) -> PreflightReport:
    """Raise on mandatory failures; explicit dependency injection is for tests.

    No environment switch can bypass these gates. Injected create_app adapters
    must not implicitly replace these independent startup checks.
    """
    checks: list[str] = []
    limitations: list[str] = []
    stage = "CONFIGURATION"
    try:
        settings.validate()
        stage = "MODEL_SCHEMA"
        schema_compat.check_production_output_schemas()
        checks.append("model_output_schema_subset")
        stage = "STORAGE"
        _check_storage(settings, store)
        checks.append("sqlite_wal_write_and_integrity")
        stage = "RESOURCES"
        _check_resources()
        checks.append("proto_cjk_png")
        if settings.editor_backend == "codex":
            stage = "MODEL"
            await _check_model_router_availability(
                settings, model_router, checks, limitations
            )
        if settings.notion_backend == "notion":
            stage = "NOTION"
            await _check_notion_availability(
                settings, http_transport, checks, limitations
            )
        if settings.todofy_backend == "todofy":
            stage = "TODOFY"
            await _check_todofy_availability(
                settings, http_transport, checks, limitations
            )
        if settings.mail_backend == "resend":
            stage = "MAIL"
            adapters.Resend(
                settings.resend_api_key,
                settings.from_email,
                settings.recipient_email,
            )
            checks.append("resend_configuration_only")
            limitations.append(
                "Resend sending-only keys lack a universal read probe; key "
                "validity, domain and delivery remain unverified. No email "
                "was sent."
            )
    except PreflightError:
        raise
    # Startup is a provider boundary; report only safe stage/type metadata.
    except Exception as error:  # noqa: BLE001
        diagnostics.record_failure(logger, phase=stage.lower(), error=error)
        raise PreflightError(stage + "_CHECK_FAILED") from None
    return PreflightReport(tuple(checks), tuple(limitations))
