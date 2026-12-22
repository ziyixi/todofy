"""The operations routes: their own identity, the Notion replica only.

Synthetic material and an offline FakeWorkspace; no provider, mail or model.
"""

import re

import fastapi.testclient as clients
import pytest

import newsletter.app as application
import newsletter.notion_content as newsletter_notion_content
import newsletter.notion_journal as notion_journal
import newsletter.notion_sync as notion_sync
import newsletter.settings as settings
import tests.support.notion_content as notion_content

OPS, EDITOR, SEND, MONITOR = "o" * 32, "e" * 32, "s" * 32, "m" * 32
ROUTES = ("/internal/ops/notion/reconcile", "/internal/ops/notion/retry")
KEY = "material:offline-fixture"
DESTINATION = {
    "materials": "offline-materials",
    "editions": "offline-editions",
    "include_personal": False,
}
WRITE = re.compile(r"\s*(INSERT|UPDATE|DELETE|REPLACE)\b", re.IGNORECASE)
REPLICA = re.compile(
    r"\b(notion_entities|notion_versions|deployment_activities)\b"
)
BUSINESS = re.compile(
    r"\b(editions|packets|workflow_attempts|workflow_runs|collection_runs)\b"
)


def config(tmp_path, **changes):
    values = {
        "data_dir": tmp_path / "data",
        "editor_token": EDITOR,
        "send_token": SEND,
        "monitor_token": MONITOR,
        "ops_token": OPS,
    }
    return settings.Settings(**{**values, **changes})


@pytest.fixture
def client(tmp_path):
    with clients.TestClient(
        application.create_app(config(tmp_path), start_worker=False)
    ) as client:
        yield client


def replica(client):
    """A Notion consumer on the service's store, with an offline workspace."""
    api = notion_content.FakeWorkspace()
    journal = notion_journal.NotionJournal(client.app.state.store, DESTINATION)
    sync = notion_sync.NotionSync(journal, api, include_personal=False)
    client.app.state.notion_sync = sync
    journal.enqueue(
        "material",
        newsletter_notion_content.material_projection(
            notion_content.candidate(),
            key=KEY,
            first_seen="2026-09-07",
            run_id="offline-run",
            fixture=True,
        ),
    )
    return api, journal, sync


def test_only_the_ops_identity_reaches_the_routes_and_nothing_else(client):
    for path in ROUTES:
        for token in (None, EDITOR, SEND, MONITOR):
            headers = {"Authorization": "Bearer " + token} if token else {}
            assert client.post(path, headers=headers).status_code == 401
    ops = {"Authorization": "Bearer " + OPS}
    assert (
        client.get("/internal/monitoring/status", headers=ops).status_code
        == 401
    )
    assert (
        client.get("/internal/deployment/drain", headers=ops).status_code == 401
    )
    assert client.post("/v1/runs", headers=ops, json={}).status_code == 401
    assert client.get(ROUTES[0], headers=ops).status_code == 405


def test_unconfigured_ops_identity_fails_closed(tmp_path):
    with clients.TestClient(
        application.create_app(
            config(tmp_path, ops_token=""), start_worker=False
        )
    ) as client:
        for path in ROUTES:
            assert client.post(path).status_code == 401
            assert (
                client.post(
                    path, headers={"Authorization": "Bearer "}
                ).status_code
                == 401
            )


@pytest.mark.parametrize("reused", [EDITOR, SEND, MONITOR, "short"])
def test_ops_identity_is_a_distinct_machine_token(tmp_path, reused):
    with pytest.raises(ValueError, match="distinct machine tokens"):
        config(tmp_path, ops_token=reused).validate()


def test_disabled_replica_and_any_parameter_are_refused(client):
    ops = {"Authorization": "Bearer " + OPS}
    for path in ROUTES:
        answer = client.post(path, headers=ops)
        assert (answer.status_code, answer.json()) == (
            409,
            {"error": "notion_disabled"},
        )
        assert (
            client.post(
                path, headers=ops, json={"conclusion": "landed"}
            ).status_code
            == 400
        )


@pytest.mark.parametrize("path", ROUTES)
def test_operations_change_only_the_notion_replica(client, path):
    api, journal, sync = replica(client)
    api.fail("create", landed=True)
    assert client.portal.call(sync.step)
    assert journal.entity(KEY)["create_state"] == "unknown"
    store = client.app.state.store
    statements: list[str] = []
    store.db.set_trace_callback(statements.append)
    try:
        answer = client.post(path, headers={"Authorization": "Bearer " + OPS})
    finally:
        store.db.set_trace_callback(None)
    assert answer.status_code == 200
    assert answer.json() == {
        "version": 1,
        "checked": 1,
        "confirmed": 1,
        "absent": 0,
        "retried": 0,
        "conflict": 0,
        "unavailable": 0,
        "remaining": 0,
    }
    assert journal.entity(KEY)["create_state"] == "ready"
    writes = [statement for statement in statements if WRITE.match(statement)]
    assert writes and all(REPLICA.search(statement) for statement in writes)
    assert not any(BUSINESS.search(statement) for statement in statements)
    # Only the consumer writes to Notion; the operation read once.
    assert [name for name, _ in api.calls] == ["lookup", "create", "lookup"]


def test_a_closed_deployment_gate_refuses_operations(tmp_path):
    with clients.TestClient(
        application.create_app(
            config(tmp_path),
            start_worker=False,
        )
    ) as client:
        client.app.state.store.deployment.begin("maintenance-test")
        api, journal, _ = replica(client)
        for path in ROUTES:
            answer = client.post(
                path, headers={"Authorization": "Bearer " + OPS}
            )
            assert (answer.status_code, answer.json()) == (
                503,
                {"error": "deployment_draining"},
            )
            assert answer.headers["Retry-After"] == "30"
        assert not api.calls
        assert journal.entity(KEY)["create_state"] == "new"
