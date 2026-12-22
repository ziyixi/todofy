"""The operations routes: their own identity, and nothing left to do."""

import fastapi.testclient as clients
import pytest

import newsletter.app as application
import newsletter.settings as settings

OPS, EDITOR, SEND, MONITOR = "o" * 32, "e" * 32, "s" * 32, "m" * 32
ROUTES = ("/internal/ops/notion/reconcile", "/internal/ops/notion/retry")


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


def test_both_operations_are_off(client):
    for path in ROUTES:
        answer = client.post(path, headers={"Authorization": "Bearer " + OPS})
        assert (answer.status_code, answer.json()) == (
            409,
            {"error": "notion_disabled"},
        )
