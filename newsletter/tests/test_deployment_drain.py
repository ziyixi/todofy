"""Deployment races and uncertainty use only synthetic local state."""

import asyncio
import concurrent.futures as futures
import contextlib
import importlib.resources as resources
import io
import json
import threading
import types

import fastapi.testclient as testclient
import pytest

import newsletter.adapters as adapters
import newsletter.app as application
import newsletter.delivery as delivery
import newsletter.deployment_client as client
import newsletter.drain as drain
import newsletter.editor as editor
import newsletter.settings as settings
import newsletter.store as storage
import newsletter.worker as worker
import tests.support.editor as editor_support


def queued(database, key="edition"):
    request = json.loads(
        resources.files("newsletter")
        .joinpath("fixtures/packets.json")
        .read_text()
    )[0]
    packet = database.put_packet(request)
    return database.prepare(
        {
            "request_key": key,
            "issue_date": "2026-09-05",
            "packet_ids": [packet["id"]],
        }
    )


class ExecutingEditor:
    """Spend one real SDK request inside the worker's edition activity."""

    def __init__(self, live):
        self.live = live

    async def prepare(self, packets, issue_date, workspace):
        workspace.mkdir(parents=True, exist_ok=True)
        await self.live.execute("{}", {}, "Synthetic policy.", workspace)
        raise AssertionError("The synthetic turn must not complete")


def service_worker(database, tmp_path):
    return worker.Worker(
        database,
        editor.MockEditor(),
        tmp_path / "jobs",
        30,
    )


def drain_history(database):
    return {
        table: [
            tuple(row)
            for row in database.db.execute(f"SELECT * FROM {table} ORDER BY id")
        ]
        for table in ("deployment_activities", "packets", "editions")
    }


def test_admission_closes_once_and_opens_again(store):
    gate = store.deployment
    closed = gate.close_admission()
    assert closed["state"] == "draining"
    assert closed["request_key"].startswith(drain.STOP_PREFIX)
    assert gate.close_admission() == closed
    gate.reopen_admission()
    assert gate.status()["state"] == "active"
    gate.reopen_admission()
    assert gate.close_admission()["request_key"] != closed["request_key"]


def test_admission_and_closing_are_atomic_under_concurrency(store):
    for _ in range(12):
        ready = threading.Barrier(2)
        held = threading.Event()
        released = threading.Event()

        def admit(ready=ready, held=held, released=released):
            ready.wait(timeout=5)
            with store.deployment.activity("test", required=False) as allowed:
                held.set()
                released.wait(timeout=5)
                return allowed

        with futures.ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(admit)
            ready.wait(timeout=5)
            store.deployment.close_admission()
            assert held.wait(timeout=5)
            with store.deployment.activity("later", required=False) as allowed:
                assert not allowed
            busy = store.deployment.status()["busy"]
            released.set()
            admitted = pending.result(timeout=5)
            assert busy is admitted
            assert not store.deployment.status()["busy"]
            store.deployment.reopen_admission()


async def test_queue_waits_for_the_gate_and_worker_resumes(store, tmp_path):
    edition = queued(store)
    background = service_worker(store, tmp_path)
    store.deployment.close_admission()
    assert not await background.step()
    assert store.get(edition["id"])["state"] == "queued"
    assert store.deployment.status()["queued"]["editions"] == 1
    store.deployment.reopen_admission()
    assert await background.step()
    assert store.get(edition["id"])["state"] == "ready"


async def test_active_worker_finishes_while_admission_is_closed(
    store, tmp_path, monkeypatch
):
    edition = queued(store)
    background = service_worker(store, tmp_path)
    entered, finish = asyncio.Event(), asyncio.Event()

    async def prepare(value, packets):
        entered.set()
        await finish.wait()
        store.finish(value["id"], state="failed", error_code="synthetic")

    monkeypatch.setattr(background, "prepare", prepare)
    pending = asyncio.create_task(background.step())
    await entered.wait()
    assert store.deployment.close_admission()["busy"] is True
    finish.set()
    assert await pending
    assert store.get(edition["id"])["state"] == "failed"
    assert store.deployment.status()["busy"] is False


async def test_send_finishes_then_unknown_is_preserved(store, tmp_path):
    edition = queued(store)
    assert await service_worker(store, tmp_path).step()
    edition = store.get(edition["id"])
    entered, finish = asyncio.Event(), asyncio.Event()

    class AmbiguousMail:
        async def send(self, value, key):
            entered.set()
            await finish.wait()
            raise adapters.AdapterError("synthetic_unknown", ambiguous=True)

    approval = {
        "id": edition["id"],
        "request_key": "send",
        "expected_render_hash": edition["rendered"]["render_hash"],
    }
    pending = asyncio.create_task(
        delivery.send_edition(
            store, AmbiguousMail(), approval, real_delivery=False
        )
    )
    await entered.wait()
    assert store.deployment.close_admission()["busy"] is True
    finish.set()
    assert (await pending)["delivery_state"] == "unknown"
    finished = store.deployment.status()
    assert finished["busy"] is False
    assert finished["unknown"]["delivery"] == 1
    store.deployment.reopen_admission()
    repeated = await delivery.send_edition(
        store, AmbiguousMail(), approval, real_delivery=False
    )
    assert repeated["delivery_state"] == "unknown"


def test_cancel_requires_exclusive_restart_recovery(store):
    def cancelled():
        with store.deployment.activity("model"):
            store.deployment.close_admission()
            raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        cancelled()
    assert store.deployment.status()["busy"] is True
    # Production calls recover only while it owns the process lock at startup.
    store.deployment.recover()
    recovered = store.deployment.status()
    assert recovered["busy"] is False
    assert recovered["unknown"]["interrupted_activities"] == 1


def test_reopening_preserves_interrupted_history_across_stops_and_restart(
    tmp_path,
):
    path = tmp_path / "newsletter.sqlite3"
    with contextlib.closing(storage.Store(path, "mock")) as database:
        edition = queued(database)
        database.finish(edition["id"], state="failed", delivery_state="unknown")
        database.db.execute("UPDATE packets SET projection='unknown'")
        database.db.executemany(
            "INSERT INTO deployment_activities VALUES (?,?,'interrupted')",
            [(f"historical-{index}", "model") for index in range(32)],
        )
        previous = drain_history(database)
        gate = database.deployment
        closed = gate.close_admission()
        assert closed["busy"] is False
        assert closed["inflight"]["activities"] == 0
        assert closed["unknown"]["interrupted_activities"] == 32
        assert closed["unknown"]["delivery"] == 1
        # Keep the old projection in storage, outside the drain counts.
        assert "packets" not in closed["unknown"]

        gate.reopen_admission()
        reopened = gate.status()
        assert reopened["state"] == "active"
        assert reopened["unknown"] == closed["unknown"]
        assert drain_history(database) == previous
        # Admission allows new local work; no Worker or provider is invoked.
        with gate.activity("new-local-work") as allowed:
            assert allowed
        assert drain_history(database) == previous

        assert gate.close_admission()["unknown"] == closed["unknown"]
        assert drain_history(database) == previous

    with contextlib.closing(storage.Store(path, "mock")) as database:
        database.recover()
        database.deployment.recover()
        database.deployment.reopen_admission()
        assert database.deployment.status() == reopened
        assert drain_history(database) == previous


def test_restart_keeps_provider_ledgers_fail_closed(tmp_path):
    path = tmp_path / "newsletter.sqlite3"
    with contextlib.closing(storage.Store(path, "mock")) as database:
        edition = queued(database)
        database.finish(edition["id"], delivery_state="submitting")
        assert database.deployment.close_admission()["busy"] is True
    with contextlib.closing(storage.Store(path, "mock")) as database:
        database.recover()
        database.deployment.recover()
        # Only the reopening lets work in, not the recovery before it.
        with database.deployment.activity("worker", required=False) as allowed:
            assert not allowed
        recovered = database.deployment.status()
        assert recovered["state"] == "draining"
        assert recovered["busy"] is False
        assert recovered["unknown"]["delivery"] == 1


@pytest.mark.parametrize("state", ["draining", "frozen"])
def test_a_gate_an_older_version_left_closed_opens_again(store, state):
    # Releases once closed the gate under a key of their own, and froze it.
    store.db.execute(
        "INSERT INTO deployment_drains VALUES ('release',?,'{}')", (state,)
    )
    store.db.execute("UPDATE deployment_gate SET request_key='release'")
    assert store.deployment.closed()
    store.deployment.reopen_admission()
    assert store.deployment.status()["state"] == "active"
    with store.deployment.activity("worker", required=False) as allowed:
        assert allowed


def test_http_auth_and_all_new_admission(tmp_path):
    configuration = settings.Settings(
        data_dir=tmp_path,
        editor_token="e" * 32,
        send_token="s" * 32,
    )
    path = "/internal/deployment/drain"
    auth = {"Authorization": "Bearer " + "s" * 32}
    edit = {"Authorization": "Bearer " + "e" * 32}
    run = {"request_key": "run", "issue_date": "2026-09-05"}
    with testclient.TestClient(
        application.create_app(configuration, start_worker=False)
    ) as http:
        assert http.post(path).status_code == 401
        assert http.post(path, headers=edit).status_code == 401
        assert http.post("/v1/runs", json=run, headers=edit).is_success
        closed = http.post(path, headers=auth)
        assert closed.headers["Cache-Control"] == "no-store"
        assert closed.json()["state"] == "draining"
        assert closed.json()["queued"]["collection_runs"] == 1
        for repeated in (run, {**run, "request_key": "another"}):
            refused = http.post("/v1/runs", json=repeated, headers=edit)
            assert refused.status_code == 503
            assert refused.json() == {"error": "deployment_draining"}
            assert refused.headers["Retry-After"] == "30"
        assert http.get("/healthz").status_code == 200


@pytest.fixture
def stopping(store, monkeypatch):
    """The stop command against a real gate, on a clock its waits move."""
    clock = types.SimpleNamespace(now=0.0, on_wait=lambda: None)

    def sleep(seconds):
        clock.now += seconds
        clock.on_wait()

    monkeypatch.setattr(
        client, "close_admission", store.deployment.close_admission
    )
    monkeypatch.setattr(client.time, "monotonic", lambda: clock.now)
    monkeypatch.setattr(client.time, "sleep", sleep)
    return clock


def test_stop_closes_admission_and_waits_for_running_work(store, stopping):
    queued(store)
    store.claim()
    stopping.on_wait = lambda: (
        store.db.execute("UPDATE editions SET state='ready'")
        if stopping.now >= 900
        else None
    )
    status = client.stop(1680)
    assert (status["state"], status["busy"]) == ("draining", False)
    assert stopping.now == 900
    with (
        pytest.raises(drain.DrainError),
        store.deployment.activity("admission"),
    ):
        pass
    store.deployment.reopen_admission()
    assert store.deployment.status()["state"] == "active"


def test_stop_leaves_a_lost_activity_to_the_next_process(store, stopping):
    store.db.execute(
        "INSERT INTO deployment_activities VALUES ('lost','worker','uncertain')"
    )
    assert client.stop(1680)["busy"] is True
    assert stopping.now == client.LEFTOVER_SECONDS


def test_stop_gives_up_on_work_that_outlasts_it(store, stopping):
    queued(store)
    store.claim()
    with pytest.raises(TimeoutError, match="outlasted"):
        client.stop(60)
    assert stopping.now == 60


@pytest.mark.parametrize("timeout", [0, -1, 86401, float("nan")])
def test_stop_refuses_an_unbounded_wait(store, stopping, timeout):
    with pytest.raises(ValueError, match="wait"):
        client.stop(timeout)
    assert not store.deployment.closed()


def test_stop_survives_a_missed_read_but_not_a_dead_service(
    store, stopping, monkeypatch
):
    answers = [None, None, store.deployment.close_admission()]

    def flaky():
        answer = answers.pop(0) if answers else None
        if answer is None:
            raise OSError
        return answer

    monkeypatch.setattr(client, "close_admission", flaky)
    assert client.stop(1680)["state"] == "draining"
    with pytest.raises(OSError):  # noqa: PT011
        client.stop(1680)


@pytest.fixture
def answer(monkeypatch):
    """Let the service answer the stop with one synthetic body."""

    def install(value):
        opener = types.SimpleNamespace(
            open=lambda *args, **kwargs: io.BytesIO(json.dumps(value).encode())
        )
        monkeypatch.setattr(
            client.request, "build_opener", lambda *args: opener
        )

    monkeypatch.setenv("NEWSLETTER_SEND_TOKEN", "synthetic-private-token")
    return install


@pytest.mark.parametrize(
    "field,bad",
    [
        ("version", True),
        ("version", 2),
        ("request_key", None),
        ("state", "active"),
        ("state", "resumed"),
        ("state", []),
        ("busy", 0),
        ("busy", True),
        ("queued", {}),
        ("unknown", []),
        ("inflight", {}),
        ("content", "Synthetic private body must not be accepted"),
    ],
)
def test_wire_response_rejects_malformed_200(store, answer, field, bad):
    value = store.deployment.close_admission()
    answer(value)
    assert client.close_admission() == value
    answer({**value, field: bad})
    with pytest.raises(ValueError, match=r"[Dd]eployment"):
        client.close_admission()


@pytest.mark.parametrize("section", ["inflight", "unknown", "queued"])
@pytest.mark.parametrize("count", [-1, True, 1.5, "0"])
def test_wire_response_requires_nonnegative_integer_counts(
    store, answer, section, count
):
    value = store.deployment.close_admission()
    first = next(iter(value[section]))
    value[section][first] = count
    answer(value)
    with pytest.raises(ValueError, match="counts"):
        client.close_admission()


def test_the_attempt_ledger_counts_without_activity(store):
    store.db.execute("CREATE TABLE workflow_attempts (state TEXT NOT NULL)")
    store.db.execute("INSERT INTO workflow_attempts VALUES ('running')")
    assert store.deployment.close_admission()["busy"] is True


def test_real_service_reopens_the_gate_its_predecessor_stopped_with(tmp_path):
    configuration = settings.Settings(
        data_dir=tmp_path,
        editor_token="e" * 32,
        send_token="s" * 32,
    )
    auth = {"Authorization": "Bearer " + "s" * 32}
    with testclient.TestClient(application.create_app(configuration)) as http:
        closed = http.post("/internal/deployment/drain", headers=auth)
        assert closed.json()["state"] == "draining"
        assert http.app.state.store.deployment.closed()
    with testclient.TestClient(application.create_app(configuration)) as http:
        assert not http.app.state.store.deployment.closed()


@pytest.mark.parametrize("cleanup_error", [RuntimeError, TimeoutError])
async def test_remote_timeout_and_failed_cleanup_hold_outer_worker_activity(
    tmp_path, fake_router, monkeypatch, cleanup_error
):
    path = tmp_path / "newsletter.sqlite3"
    with contextlib.closing(storage.Store(path, "live")) as database:
        edition = queued(database)
        fake_router.turn.hang = True
        fake_router.close_error = cleanup_error("synthetic cleanup failure")

        background = worker.Worker(
            database,
            ExecutingEditor(
                editor_support.live_editor(tmp_path, timeout_seconds=0.03)
            ),
            tmp_path / "jobs",
            30,
        )
        pending = asyncio.create_task(background.step())
        await fake_router.turn.started.wait()
        database.deployment.close_admission()
        assert await pending
        assert database.get(edition["id"])["state"] == "failed"
        assert not fake_router.closed
        assert database.deployment.status()["inflight"]["activities"] == 1
    # Local ownership alone cannot establish that a remote SDK context stopped.
    with contextlib.closing(storage.Store(path, "live")) as database:
        database.recover()
        database.deployment.recover()
        assert database.deployment.status()["busy"] is True
        fake_router.close_error = None
        await database.deployment.confirm_closing(fake_router)
        confirmed = database.deployment.status()
        # Its local work had ended; the confirmed Close finishes it.
        assert confirmed["unknown"]["interrupted_activities"] == 0
        assert confirmed["busy"] is False


async def test_a_failed_close_is_retried_until_confirmed_without_restart(
    tmp_path, fake_router
):
    with contextlib.closing(
        storage.Store(tmp_path / "newsletter.sqlite3", "live")
    ) as database:
        queued(database)
        fake_router.turn.hang = True
        fake_router.close_error = TimeoutError("synthetic cleanup failure")
        background = worker.Worker(
            database,
            ExecutingEditor(
                editor_support.live_editor(tmp_path, timeout_seconds=0.03)
            ),
            tmp_path / "jobs",
            30,
        )
        assert await background.step()
        # A retry that still fails keeps a stop waiting.
        await database.deployment.confirm_closing(fake_router)
        assert database.deployment.close_admission()["busy"] is True
        fake_router.close_error = None
        await database.deployment.confirm_closing(fake_router)
        assert fake_router.closed
        confirmed = database.deployment.status()
        assert confirmed["busy"] is False
        assert confirmed["unknown"]["interrupted_activities"] == 0


async def test_close_retries_leave_running_activities_alone(
    tmp_path, fake_router
):
    with contextlib.closing(
        storage.Store(tmp_path / "newsletter.sqlite3", "live")
    ) as database:
        with database.deployment.activity("model"):
            drain.register_model_context("conversations/synthetic-running")
            await database.deployment.confirm_closing(fake_router)
            assert not fake_router.closed
            assert database.deployment.status()["inflight"]["activities"] == 1
        # Ended with its Close unconfirmed, it now waits for the retry.
        await database.deployment.confirm_closing(fake_router)
        assert fake_router.closed
        assert database.deployment.status()["busy"] is False


async def test_retry_loop_survives_a_failed_round(tmp_path, fake_router):
    with contextlib.closing(
        storage.Store(tmp_path / "newsletter.sqlite3", "live")
    ) as database:
        with database.deployment.activity("model"):
            drain.register_model_context("conversations/synthetic-retried")
        fake_router.close_error = RuntimeError("synthetic transport failure")
        loop = asyncio.create_task(
            database.deployment.retry_closes(fake_router, interval=0.01)
        )
        await asyncio.sleep(0.05)
        assert database.deployment.status()["busy"] is True
        fake_router.close_error = None
        for _ in range(100):
            if not database.deployment.status()["busy"]:
                break
            await asyncio.sleep(0.01)
        loop.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await loop
        assert database.deployment.status()["busy"] is False


async def test_outer_timeout_during_remote_close_cannot_clear_uncertainty(
    tmp_path, fake_router
):
    with contextlib.closing(
        storage.Store(tmp_path / "newsletter.sqlite3", "live")
    ) as database:
        edition = queued(database)
        fake_router.turn.hang = True
        fake_router.close_hang = True
        background = worker.Worker(
            database,
            ExecutingEditor(
                editor_support.live_editor(tmp_path, timeout_seconds=0.03)
            ),
            tmp_path / "jobs",
            0.1,
        )
        assert await background.step()
        assert database.get(edition["id"])["state"] == "failed"
        assert not fake_router.closed
        assert database.deployment.status()["busy"] is True


async def test_a_stop_ends_batch_waits_and_the_turn_reruns_streamed(
    store, tmp_path, fake_router
):
    fake_router.batch_polls = None
    workspace = tmp_path / "job"
    workspace.mkdir()
    model = editor_support.live_editor(
        tmp_path, batch=True, batch_patience_seconds=600, poll_seconds=0.01
    )

    async def stop_after_first_poll():
        while not fake_router.polls:
            await asyncio.sleep(0.005)
        store.deployment.close_admission()

    with store.deployment.activity("worker"):
        stopping = asyncio.create_task(stop_after_first_poll())
        text, _, _ = await model.execute("{}", {}, "fixture", workspace)
        await stopping
        # Nothing new waits on the queue once admission is closed.
        await model.execute("{}", {}, "fixture", workspace)
    assert json.loads(text)["review"]["passed"]
    assert [c.batch for c in fake_router.conversations] == [True, False, False]
    assert fake_router.closed
    assert store.deployment.status()["busy"] is False
