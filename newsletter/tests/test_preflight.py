"""Offline startup gates with synthetic SDK and HTTP providers."""

import asyncio
import dataclasses
import types

import httpx
import model_router_client as models
import pytest

import newsletter.content_config as content_config
import newsletter.errors as errors
import newsletter.model_client as model_client
import newsletter.notion_api as notion_api
import newsletter.preflight as preflight
import newsletter.schema_compat as schema_compat
import newsletter.settings as newsletter_settings
import newsletter.store as newsletter_store
import newsletter.workflow.story_editor as story_editor
import tests.support.content as sample


@pytest.fixture
def live(settings, tmp_path):
    home = tmp_path / "isolated-auth"
    home.mkdir()
    sample.install(tmp_path / "content-config")
    return dataclasses.replace(
        settings,
        mode="live",
        content_config_dir=tmp_path / "content-config",
        editor_backend="codex",
        model_router_url="https://models.example.test",
        model_router_token="synthetic-token",
    )


@pytest.fixture
def router(monkeypatch):
    chosen = content_config.run_models(sample.snapshot())
    state = types.SimpleNamespace(
        requests=[],
        models=[chosen.model, chosen.writing_model],
        fail="",
        hang=False,
    )

    class Client:
        async def list_models(self):
            state.requests.append("models/list")
            if state.fail:
                raise models.ModelRouterError(state.fail)
            if state.hang:
                await asyncio.Event().wait()
            return models.ListModelsResponse(
                models=tuple(
                    models.Model(id=model, configured=True, kind="text")
                    for model in state.models
                )
            )

    client = Client()
    monkeypatch.setattr(
        model_client, "configured_client", lambda *args, **kwargs: client
    )
    return client, state


async def test_mock_checks_real_resources_without_provider_calls(
    settings,
):
    with pytest.MonkeyPatch.context() as patch:

        def unexpected(*args, **kwargs):
            raise AssertionError("No provider may be selected in mock mode")

        patch.setattr(model_client, "configured_client", unexpected)
        report = await preflight.preflight(settings)
    assert report.checks == (
        "model_output_schema_subset",
        "sqlite_wal_write_and_integrity",
        "proto_cjk_png",
    )
    assert not report.limitations
    assert list(settings.data_dir.iterdir()) == []


async def test_invalid_writer_schema_stops_before_storage_or_providers(
    settings, monkeypatch
):
    real_writer_schema = story_editor.story_writer_schema

    def broken_writer(*args, **kwargs):
        schema = real_writer_schema(*args, **kwargs)
        schema["properties"]["supplemental_packets"]["uniqueItems"] = True
        return schema

    def unexpected(*args, **kwargs):
        raise AssertionError("A bad schema must stop before other startup work")

    monkeypatch.setattr(story_editor, "story_writer_schema", broken_writer)
    monkeypatch.setattr(preflight, "_check_storage", unexpected)
    monkeypatch.setattr(preflight, "_check_model_router", unexpected)
    with pytest.raises(preflight.PreflightError) as error:
        await preflight.preflight(settings)
    assert error.value.code == "MODEL_SCHEMA_CHECK_FAILED"
    assert not settings.data_dir.exists()
    # The independent catalog gate catches the same future regression offline.
    with pytest.raises(errors.EditorError, match="configuration"):
        schema_compat.check_production_output_schemas()


async def test_existing_database_is_checked_without_changing_records(settings):
    store = newsletter_store.Store(
        settings.data_dir / "newsletter.sqlite3", "mock"
    )
    try:
        before = list(store.db.iterdump())
        await preflight.preflight(settings, store=store)
        assert list(store.db.iterdump()) == before
    finally:
        store.close()


async def test_live_reads_router_capabilities_without_inference(live, router):
    client, state = router
    report = await preflight.preflight(live, model_router=client)
    assert state.requests == ["models/list"]
    assert "model_router_capabilities" in report.checks


def activate_models(live, *, model, writing_model):
    """Make another revision current that names these models."""
    files = {
        **sample.snapshot()["files"],
        content_config.MODELS_FILE: (
            f"model: {model}\nwriting_model: {writing_model}\nefforts: {{}}\n"
        ),
    }
    content_config.install_snapshot(
        live.content_config_dir, content_config.build_snapshot(files, "a" * 40)
    )


async def test_the_active_bundle_names_the_models_the_router_must_have(
    live, router
):
    client, state = router
    await preflight.preflight(live, model_router=client)
    activate_models(live, model="models/next", writing_model="models/writer")
    with pytest.raises(preflight.PreflightError) as error:
        await preflight.preflight(live, model_router=client)
    assert error.value.code == "MODEL_UNAVAILABLE"
    state.models = ["models/next", "models/writer"]
    await preflight.preflight(live, model_router=client)


async def test_live_startup_needs_an_installed_configuration(
    live, router, tmp_path
):
    client, state = router
    empty = dataclasses.replace(live, content_config_dir=tmp_path / "empty")
    with pytest.raises(preflight.PreflightError) as error:
        await preflight.preflight(empty, model_router=client)
    assert error.value.code == "CONTENT_CONFIG_UNAVAILABLE"
    assert state.requests == []


async def test_a_router_that_is_away_does_not_stop_the_start(
    live, router, monkeypatch
):
    client, state = router
    for reason in ("fail", "hang"):
        monkeypatch.setattr(preflight, "MODEL_TIMEOUT", 0.05)
        monkeypatch.setattr(state, reason, "UNAVAILABLE")
        report = await preflight.preflight(live, model_router=client)
        assert "model_router_temporarily_unavailable" in report.checks
        assert "model_router_capabilities" not in report.checks


@pytest.mark.parametrize(
    "failure", ["missing-model", "missing-writing-model", "refused"]
)
async def test_router_startup_failures_are_safe(live, router, failure):
    client, state = router
    state.fail = "UNAUTHENTICATED" if failure == "refused" else ""
    if failure == "missing-model":
        state.models = ["models/missing"]
    if failure == "missing-writing-model":
        # The sample names one model for both roles; a separate writer must
        # be in the catalog too.
        activate_models(
            live, model=state.models[0], writing_model="models/writer"
        )
    with pytest.raises(preflight.PreflightError):
        await preflight.preflight(live, model_router=client)


async def test_missing_font_is_a_startup_failure(settings, monkeypatch):
    def missing(*args, **kwargs):
        raise ValueError("private-configured-path")

    monkeypatch.setattr(preflight.charts, "render_chart_png", missing)
    with pytest.raises(
        preflight.PreflightError, match="RESOURCES_CHECK_FAILED"
    ):
        await preflight.preflight(settings)


@pytest.fixture
def providers(live):
    return dataclasses.replace(
        live,
        notion_backend="notion",
        notion_token="synthetic-notion-key-for-offline-tests",
        notion_materials_data_source_id="12345678-1234-1234-1234-123456789abc",
        notion_editions_data_source_id="22345678-1234-1234-1234-123456789abc",
        todofy_backend="todofy",
        todofy_base_url="https://todofy.example.org",
        todofy_user="synthetic-user",
        todofy_password="synthetic-password",
        mail_backend="resend",
        allow_send=True,
        resend_api_key="synthetic-send-key",
        from_email="Newsletter <sender@example.org>",
        recipient_email="reader@example.org",
    )


@pytest.fixture
def dual_notion(providers):
    return dataclasses.replace(
        providers,
        todofy_backend="disabled",
    )


def dual_notion_response(settings, kind):
    target = (
        settings.notion_editions_data_source_id
        if kind == "material"
        else settings.notion_materials_data_source_id
    )
    properties = {}
    for key, spec in notion_api.SCHEMAS[kind].items():
        detail = {}
        if spec.type in {"select", "multi_select"}:
            detail = {"options": [{"name": name} for name in spec.options]}
        elif spec.type == "relation":
            detail = {
                "data_source_id": target,
                "type": "single_property",
                "single_property": {},
            }
        properties[spec.name if key != "title" else "My renamed title"] = {
            "id": "title" if key == "title" else kind + "_" + key,
            "type": spec.type,
            spec.type: detail,
        }
    return {
        "object": "data_source",
        "id": settings.notion_materials_data_source_id
        if kind == "material"
        else settings.notion_editions_data_source_id,
        "properties": properties,
    }


async def test_dual_notion_validates_both_schemas_read_only(
    dual_notion, router
):
    module, _ = router
    calls = []

    def handler(request):
        calls.append(request)
        assert request.method == "GET"
        assert request.url.host == "api.notion.com"
        assert (
            request.headers["authorization"]
            == "Bearer " + dual_notion.notion_token
        )
        assert request.headers["notion-version"] == "2026-03-11"
        kind = (
            "material"
            if request.url.path.endswith(
                dual_notion.notion_materials_data_source_id
            )
            else "edition"
        )
        return httpx.Response(200, json=dual_notion_response(dual_notion, kind))

    report = await preflight.preflight(
        dual_notion,
        model_router=module,
        http_transport=httpx.MockTransport(handler),
    )
    assert [request.url.path for request in calls] == [
        "/v1/data_sources/" + dual_notion.notion_materials_data_source_id,
        "/v1/data_sources/" + dual_notion.notion_editions_data_source_id,
    ]
    assert "notion_dual_data_sources_and_managed_schema" in report.checks
    assert any("Update content" in item for item in report.limitations)
    assert any(
        "no page or column was created or changed" in item
        for item in report.limitations
    )
    assert "synthetic" not in repr(report)


@pytest.mark.parametrize(
    "change,code",
    [
        ("missing", "NOTION_SCHEMA_MISSING"),
        ("type", "NOTION_SCHEMA_INVALID"),
        ("relation", "NOTION_SCHEMA_INVALID"),
        ("wrong-id", "NOTION_SCHEMA_INVALID"),
    ],
)
async def test_dual_notion_missing_or_wrong_schema_never_auto_migrates(
    dual_notion, change, code
):
    calls = []

    def handler(request):
        calls.append(request)
        assert request.method == "GET"
        kind = (
            "material"
            if request.url.path.endswith(
                dual_notion.notion_materials_data_source_id
            )
            else "edition"
        )
        value = dual_notion_response(dual_notion, kind)
        if kind == "edition":
            props = value["properties"]
            if change == "missing":
                del props[notion_api.SCHEMAS[kind]["overview"].name]
            elif change == "type":
                props[notion_api.SCHEMAS[kind]["overview"].name]["type"] = (
                    "number"
                )
            elif change == "relation":
                props[notion_api.SCHEMAS[kind]["material_ids"].name][
                    "relation"
                ]["data_source_id"] = dual_notion.notion_editions_data_source_id
            else:
                value["id"] = dual_notion.notion_materials_data_source_id
        return httpx.Response(200, json=value)

    with pytest.raises(preflight.PreflightError, match=code):
        await preflight._check_notion(dual_notion, httpx.MockTransport(handler))
    assert len(calls) == 2


@pytest.mark.parametrize(
    "status,code",
    [
        (401, "NOTION_AUTH_FAILED"),
        (403, "NOTION_AUTH_FAILED"),
        (404, "NOTION_UNAVAILABLE"),
        (302, "NOTION_UNAVAILABLE"),
    ],
)
async def test_dual_notion_auth_and_target_failures_stop_startup(
    dual_notion, router, status, code
):
    module, _ = router
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(
            status,
            json={"message": "upstream-private-secret"},
            headers={"Location": "https://elsewhere.example.org"},
        )

    with pytest.raises(preflight.PreflightError, match=code) as error:
        await preflight.preflight(
            dual_notion,
            model_router=module,
            http_transport=httpx.MockTransport(handler),
        )
    assert len(calls) == 1
    assert "private" not in repr(error.value)


@pytest.mark.parametrize(
    "failure", ["oversize", "invalid-json", "wrong-content-type"]
)
async def test_dual_notion_invalid_response_is_a_hard_failure(
    dual_notion, monkeypatch, failure
):
    monkeypatch.setattr(notion_api, "MAX_RESPONSE_BYTES", 64)

    def handler(request):
        assert request.method == "GET"
        if failure == "oversize":
            return httpx.Response(200, json={"private": "x" * 100})
        if failure == "invalid-json":
            return httpx.Response(
                200,
                content="upstream-private-body",
                headers={"Content-Type": "application/json"},
            )
        return httpx.Response(
            200, content="{}", headers={"Content-Type": "text/html"}
        )

    with pytest.raises(
        preflight.PreflightError, match="NOTION_INVALID_RESPONSE"
    ) as error:
        await preflight._check_notion(dual_notion, httpx.MockTransport(handler))
    assert "private" not in repr(error.value)


async def test_provider_probes_only_get_schema_and_public_health(
    providers, router
):
    module, _ = router
    requests = []

    def handler(request):
        requests.append(request)
        assert request.method == "GET"
        if request.url.host == "api.notion.com":
            assert request.headers["notion-version"] == "2026-03-11"
            assert (
                request.headers["authorization"]
                == "Bearer " + providers.notion_token
            )
            kind = (
                "material"
                if request.url.path
                == "/v1/data_sources/"
                + providers.notion_materials_data_source_id
                else "edition"
            )
            return httpx.Response(
                200, json=dual_notion_response(providers, kind)
            )
        assert (
            request.url.host == "todofy.example.org"
            and request.url.path == "/health"
        )
        assert "authorization" not in request.headers
        return httpx.Response(
            200, json={"service": "todofy", "status": "healthy"}
        )

    report = await preflight.preflight(
        providers,
        model_router=module,
        http_transport=httpx.MockTransport(handler),
    )
    assert len(requests) == 3
    assert "resend_configuration_only" in report.checks
    assert any("Insert content" in item for item in report.limitations)
    assert any("Basic Auth" in item for item in report.limitations)
    assert any("No email was sent" in item for item in report.limitations)
    assert "synthetic" not in repr(report)


async def test_todofy_health_failure_does_not_try_generating_endpoint(
    providers, router
):
    module, _ = router
    settings = dataclasses.replace(providers, notion_backend="disabled")
    requests = []

    def handler(request):
        requests.append(request)
        assert request.url.path == "/health"
        return httpx.Response(
            200, json={"service": "todofy", "status": "unhealthy"}
        )

    with pytest.raises(preflight.PreflightError, match="TODOFY_UNHEALTHY"):
        await preflight.preflight(
            settings,
            model_router=module,
            http_transport=httpx.MockTransport(handler),
        )
    assert len(requests) == 1


async def test_mail_header_injection_fails_before_any_email_request(
    providers, router
):
    module, _ = router
    settings = dataclasses.replace(
        providers,
        notion_backend="disabled",
        todofy_backend="disabled",
        from_email="sender@example.org\r\nBcc: other@example.org",
    )
    with pytest.raises(preflight.PreflightError, match="MAIL_CHECK_FAILED"):
        await preflight.preflight(settings, model_router=module)


@pytest.mark.parametrize(
    "change",
    [
        {"allow_send": False},
        {"resend_api_key": ""},
        {"from_email": ""},
        {"recipient_email": ""},
    ],
)
def test_resend_requires_explicit_send_enablement_and_every_address(
    providers, change
):
    # The same settings with sending switched on are accepted, so only the
    # one missing switch or value refuses the real mail backend.
    providers.validate()
    with pytest.raises(ValueError, match="explicit send enablement"):
        dataclasses.replace(providers, **change).validate()


@pytest.mark.parametrize(
    "value,enabled",
    [
        (None, False),
        ("", False),
        ("false", False),
        ("1", False),
        ("yes", False),
        ("on", False),
        ("true", True),
        ("TRUE", True),
    ],
)
def test_only_an_explicit_true_turns_sending_on(monkeypatch, value, enabled):
    environment = {} if value is None else {"NEWSLETTER_ALLOW_SEND": value}
    monkeypatch.setattr(newsletter_settings.os, "environ", environment)
    assert newsletter_settings.Settings.from_env().allow_send is enabled


@pytest.mark.parametrize(
    "failure", ["oversize", "invalid-json", "wrong-content-type"]
)
async def test_provider_response_limits_and_timeout_are_safe(
    providers, router, monkeypatch, failure
):
    module, _ = router
    monkeypatch.setattr(preflight, "MAX_RESPONSE_BYTES", 64)
    monkeypatch.setattr(preflight, "HTTP_TIMEOUT", 0.01)

    async def handler(request):
        if failure == "oversize":
            return httpx.Response(200, json={"secret": "x" * 100})
        if failure == "invalid-json":
            return httpx.Response(
                200,
                content="not-json-private-body",
                headers={"Content-Type": "application/json"},
            )
        return httpx.Response(200, text="private-error-html")

    # Dual-database Notion has its own bounded reader (tested above); the
    # shared preflight reader now serves the Todofy health probe.
    settings = dataclasses.replace(providers, notion_backend="disabled")
    with pytest.raises(preflight.PreflightError) as error:
        await preflight.preflight(
            settings,
            model_router=module,
            http_transport=httpx.MockTransport(handler),
        )
    assert error.value.code == "TODOFY_INVALID_RESPONSE"
    assert "private" not in str(error.value)


@pytest.mark.parametrize("provider", ["notion", "todofy"])
@pytest.mark.parametrize("failure", [429, 500, 503, "timeout", "network"])
async def test_optional_provider_transient_failure_does_not_block_startup(
    providers, router, monkeypatch, provider, failure, caplog
):
    module, _ = router
    settings = dataclasses.replace(
        providers,
        **{
            "todofy_backend"
            if provider == "notion"
            else "notion_backend": "disabled"
        },
    )
    monkeypatch.setattr(preflight, "HTTP_TIMEOUT", 0.01)
    calls = []

    async def handler(request):
        calls.append(request)
        if failure == "timeout":
            await asyncio.Event().wait()
        if failure == "network":
            raise httpx.ConnectError("private-provider-detail", request=request)
        return httpx.Response(
            failure, json={"message": "private-provider-detail"}
        )

    report = await preflight.preflight(
        settings,
        model_router=module,
        http_transport=httpx.MockTransport(handler),
    )
    assert len(calls) == 1
    assert provider + "_temporarily_unavailable" in report.checks
    assert (provider == "notion") == any(
        "without blocking email" in item for item in report.limitations
    )
    assert "private" not in repr(report)
    assert "private" not in caplog.text
    assert "startup check degraded" in caplog.text
    assert "resend_configuration_only" in report.checks


@pytest.mark.parametrize("status", [401, 403, 404, 302])
async def test_todofy_auth_or_target_errors_remain_hard_failures(
    providers, router, status
):
    module, _ = router
    settings = dataclasses.replace(providers, notion_backend="disabled")
    with pytest.raises(preflight.PreflightError):
        await preflight.preflight(
            settings,
            model_router=module,
            http_transport=httpx.MockTransport(
                lambda _: httpx.Response(status)
            ),
        )


async def test_modified_proto_fails_before_any_provider(settings, monkeypatch):
    monkeypatch.setattr(
        preflight.editorial_pb2,
        "DESCRIPTOR",
        types.SimpleNamespace(serialized_pb=b"modified-proto"),
    )
    with pytest.raises(
        preflight.PreflightError, match="PROTO_INTEGRITY_FAILED"
    ):
        await preflight.preflight(settings)


async def test_font_with_only_missing_glyph_boxes_is_rejected(
    settings, monkeypatch
):
    monkeypatch.setattr(
        preflight.charts,
        "load_font",
        lambda _: types.SimpleNamespace(getmask=lambda _: b"same-box"),
    )
    with pytest.raises(preflight.PreflightError, match="CJK_FONT_UNAVAILABLE"):
        await preflight.preflight(settings)
