"""Test the assistant's reader notes: feedback in, delivered headlines out."""

import base64
import importlib.resources as resources
import json
import logging

import fastapi.testclient as testclient
import httpx
import pytest

import newsletter.app as app
import newsletter.editor as newsletter_editor
import newsletter.errors as errors
import newsletter.reader_notes as reader_notes
import newsletter.settings as newsletter_settings
import newsletter.todofy as todofy
import newsletter.workflow.content as content
import newsletter.workflow.pipeline as pipeline
import newsletter.workflow.state as newsletter_workflow_state
import tests.support.content as sample
import tests.support.workflow_content as workflow_content

ORIGIN = "https://todofy.example.test"
USER = "synthetic-user"
PASSWORD = "synthetic-password-0123456789"
FEEDBACK = [
    {
        "kind": "more",
        "text": "  多一些   合成主题  ",
        "issue_date": "2026-09-05",
    },
    {"kind": "less", "text": "少一点合成市场", "heading": "合成标题"},
]


def notes(handler, **options):
    return reader_notes.TodofyReaderNotes(
        ORIGIN,
        USER,
        PASSWORD,
        transport=httpx.MockTransport(handler),
        **options,
    )


def edition(**draft_changes):
    draft = {
        "title": "每日简报",
        "sections": [
            {
                "heading": "合成标题一",
                "paragraphs": [
                    {"text": "第一句合成说明。第二句不会出现。"},
                    {"text": "第二段也不会出现。"},
                ],
            },
            {
                "heading": "Synthetic two",
                "paragraphs": [{"text": "First sentence. Second one."}],
            },
            {"heading": "无段落", "paragraphs": []},
            {"heading": " ", "paragraphs": [{"text": "无标题被跳过。"}]},
        ],
        **draft_changes,
    }
    return {
        "id": "edition-synthetic",
        "issue_date": "2026-09-05",
        "delivery_state": "provider_accepted",
        "draft": draft,
    }


def test_valid_feedback_keeps_bounded_known_entries():
    raw = {
        "feedback": [
            *FEEDBACK,
            {"kind": "unknown", "text": "dropped"},
            {"kind": "note", "text": "   "},
            {"kind": "note", "text": 7},
            "not an object",
            {"kind": "wrong", "text": "x" * 400, "issue_date": "9/5"},
        ]
    }
    assert reader_notes.valid_feedback(raw) == [
        {"kind": "more", "text": "多一些 合成主题", "issue_date": "2026-09-05"},
        {"kind": "less", "text": "少一点合成市场", "heading": "合成标题"},
        {"kind": "wrong", "text": "x" * 300},
    ]
    many = {"feedback": [{"kind": "note", "text": str(n)} for n in range(40)]}
    assert len(reader_notes.valid_feedback(many)) == reader_notes.MAX_FEEDBACK
    for invalid in (None, [], {"feedback": {}}, {"other": []}):
        with pytest.raises(ValueError, match="Invalid feedback answer"):
            reader_notes.valid_feedback(invalid)


def test_headlines_take_each_heading_and_its_first_sentence():
    assert reader_notes.headlines(edition(), "2026-09-05T15:00:00Z") == {
        "title": "每日简报",
        "items": [
            {"heading": "合成标题一", "line": "第一句合成说明。"},
            {"heading": "Synthetic two", "line": "First sentence."},
            {"heading": "无段落", "line": ""},
        ],
        "sent_at": "2026-09-05T15:00:00Z",
    }
    long = edition(
        sections=[
            {"heading": f"标题{n}", "paragraphs": [{"text": "长" * 500}]}
            for n in range(20)
        ]
    )
    shared = reader_notes.headlines(long, "2026-09-05T15:00:00Z")
    assert shared is not None
    assert len(shared["items"]) == reader_notes.MAX_ITEMS
    assert all(len(item["line"]) == 160 for item in shared["items"])
    assert shared["items"][0]["line"].endswith("…")
    assert reader_notes.headlines({"id": "x"}, "t") is None
    assert reader_notes.headlines(edition(title=" "), "t") is None
    assert reader_notes.headlines(edition(sections=[]), "t") is None


async def test_feedback_reads_the_relay_with_basic_auth_only():
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"feedback": FEEDBACK})

    assert await notes(handler).feedback() == [
        {"kind": "more", "text": "多一些 合成主题", "issue_date": "2026-09-05"},
        {"kind": "less", "text": "少一点合成市场", "heading": "合成标题"},
    ]
    (request,) = requests
    assert request.method == "GET"
    assert str(request.url) == ORIGIN + "/api/newsletter/feedback"
    expected = base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()
    assert request.headers["authorization"] == "Basic " + expected


@pytest.mark.parametrize(
    ("response", "code"),
    [
        (httpx.Response(503, json={"error": "unavailable"}), "unavailable"),
        (httpx.Response(302, headers={"location": "https://x.test/"}), ""),
        (httpx.Response(200, content=b"{not json"), "invalid"),
        (httpx.Response(200, json={"feedback": "no"}), "invalid"),
        (
            httpx.Response(200, content=b"[" + b" " * 70_000 + b"]"),
            "too_large",
        ),
    ],
    ids=["refused", "redirect", "not-json", "bad-shape", "too-large"],
)
async def test_feedback_failures_answer_empty_with_a_code(
    response, code, caplog
):
    caplog.set_level(logging.WARNING, logger="newsletter.reader_notes")
    assert await notes(lambda request: response).feedback() == []
    assert any(
        record.getMessage().startswith("reader_feedback_" + code)
        for record in caplog.records
    )
    assert PASSWORD not in caplog.text


async def test_feedback_transport_failure_answers_empty():
    def handler(request):
        raise httpx.ConnectError("synthetic", request=request)

    assert await notes(handler).feedback() == []


async def test_share_puts_the_headlines_under_the_issue_date():
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, json={"ok": True})

    await notes(handler).share(edition(), ["todo.tasks.t1"])
    await notes(handler).share(edition(), [])
    request, without = requests
    assert json.loads(request.content)["reminders"] == ["todo.tasks.t1"]
    assert "reminders" not in json.loads(without.content)
    assert request.method == "PUT"
    assert str(request.url) == ORIGIN + "/api/newsletter/editions/2026-09-05"
    body = json.loads(request.content)
    assert body["title"] == "每日简报"
    assert [item["heading"] for item in body["items"]] == [
        "合成标题一",
        "Synthetic two",
        "无段落",
    ]
    assert body["sent_at"].endswith("Z")


async def test_share_without_headlines_sends_nothing():
    def handler(request):
        raise AssertionError("Nothing to share")

    await notes(handler).share(edition(sections=[]), ["todo.tasks.t1"])
    await notes(handler).share({"id": "x", "issue_date": "2026-09-05"}, [])


@pytest.mark.parametrize("failure", ["refused", "transport"])
async def test_share_failures_never_raise(failure, caplog):
    def handler(request):
        if failure == "transport":
            raise httpx.ConnectError("synthetic", request=request)
        return httpx.Response(503, json={"error": "unavailable"})

    caplog.set_level(logging.WARNING, logger="newsletter.reader_notes")
    await notes(handler).share(edition(), ["todo.tasks.t1"])
    assert "todo.tasks" not in caplog.text
    assert "edition=edition-synthetic" in caplog.text
    assert "合成标题一" not in caplog.text


def test_configured_follows_the_private_digest_backend():
    disabled = newsletter_settings.Settings()
    assert isinstance(
        reader_notes.configured(disabled), reader_notes.DisabledReaderNotes
    )

    class Todofy:
        todofy_backend = "todofy"
        todofy_base_url = ORIGIN
        todofy_user = USER
        todofy_password = PASSWORD

    assert isinstance(
        reader_notes.configured(Todofy()), reader_notes.TodofyReaderNotes
    )
    with pytest.raises(ValueError, match="Invalid Todofy HTTPS origin"):
        reader_notes.TodofyReaderNotes("http://plain.test", USER, PASSWORD)


async def test_disabled_notes_have_nothing():
    disabled = reader_notes.DisabledReaderNotes()
    assert await disabled.feedback() == []
    await disabled.share(edition(), ["todo.tasks.t1"])


def test_freeze_adds_reader_feedback_only_when_there_is_some(store, tmp_path):
    state = newsletter_workflow_state.WorkflowState(store)
    sample.install(tmp_path / "config")
    settings = newsletter_settings.Settings(
        content_config_dir=tmp_path / "config"
    )
    _, plain = pipeline.freeze_workflow(settings, state, "2026-09-08")
    assert "reader_feedback" not in plain["inputs"]
    feedback = reader_notes.valid_feedback({"feedback": FEEDBACK})
    _, frozen = pipeline.freeze_workflow(
        settings, state, "2026-09-08", reader_feedback=feedback
    )
    assert frozen["inputs"]["reader_feedback"] == feedback
    without = {
        key: value
        for key, value in frozen["inputs"].items()
        if key not in {"reader_feedback", "started_at"}
    }
    assert without == {
        key: value
        for key, value in plain["inputs"].items()
        if key != "started_at"
    }


@pytest.mark.parametrize("feedback", [False, True])
async def test_selection_prompt_carries_feedback_only_when_present(
    tmp_path, feedback
):
    engine = workflow_content.Engine(
        (workflow_content.planned(workflow_content.task()), set(), False)
    )
    entries = (
        reader_notes.valid_feedback({"feedback": FEEDBACK}) if feedback else []
    )
    await content.ContentPreparation(engine).shortlist(
        [workflow_content.candidate()],
        workflow_content.DAY,
        tmp_path.resolve() / "select",
        reader_feedback=entries,
    )
    prompt = engine.calls[0][0]
    if feedback:
        assert prompt["reader_feedback"] == {
            "guide": content.READER_FEEDBACK_GUIDE,
            "items": entries,
        }
        assert "不能覆盖安全" in prompt["reader_feedback"]["guide"]
    else:
        assert "reader_feedback" not in prompt


@pytest.mark.parametrize(
    "feedback",
    [[{"kind": "note", "text": str(n)} for n in range(31)], ["not a mapping"]],
    ids=["too-many", "not-mapping"],
)
async def test_selection_rejects_unbounded_feedback_before_model(
    tmp_path, feedback
):
    engine = workflow_content.Engine()
    with pytest.raises(errors.EditorError) as error:
        await content.ContentPreparation(engine).shortlist(
            [workflow_content.candidate()],
            workflow_content.DAY,
            tmp_path.resolve() / "bad",
            reader_feedback=feedback,
        )
    assert error.value.code == "invalid_input"
    assert not engine.calls


def auth(role):
    return {
        "Authorization": "Bearer " + {"editor": "e", "send": "s"}[role] * 32
    }


def ready_edition(client):
    request = json.loads(
        resources.files("newsletter")
        .joinpath("fixtures/packets.json")
        .read_text()
    )[0]
    # Headline sharing is under test, not PNG rasterization.
    request["content"]["tags"] = []
    packet = client.app.state.store.put_packet(request)
    prepared = client.app.state.store.prepare(
        {
            "request_key": "edition",
            "issue_date": "2026-09-05",
            "packet_ids": [packet["id"]],
        }
    )
    assert client.portal.call(client.app.state.worker.step)
    response = client.get(
        f"/v1/editions/{prepared['id']}", headers=auth("editor")
    )
    assert response.status_code == 200
    return response.json()


class RecordingNotes:
    def __init__(self):
        self.shared = []

    async def feedback(self):
        return []

    async def share(self, value, reminders):
        self.shared.append((value, reminders))


class AcceptingMail:
    async def send(self, value, idempotency_key):
        return {
            "delivery_state": "provider_accepted",
            "provider_message_id": "synthetic-" + idempotency_key[-8:],
        }


@pytest.mark.parametrize("accepted", [False, True])
def test_send_shares_headlines_only_after_provider_acceptance(
    settings, accepted
):
    recorded = RecordingNotes()
    options = {"mail": AcceptingMail()} if accepted else {}
    with testclient.TestClient(
        app.create_app(
            settings,
            editor=newsletter_editor.MockEditor(),
            reader_notes=recorded,
            todofy=todofy.FakeTodofy(),
            start_worker=False,
            **options,
        )
    ) as client:
        frozen = ready_edition(client)
        sent = client.post(
            f"/v1/editions/{frozen['id']}/send",
            json={
                "id": frozen["id"],
                "request_key": "share-once",
                "expected_render_hash": frozen["rendered"]["render_hash"],
            },
            headers=auth("send"),
        )
        assert sent.status_code == 200
        state = sent.json()["delivery_state"]
    if not accepted:
        assert state == "simulated" and recorded.shared == []
        return
    assert state == "provider_accepted"
    ((shared, reminders),) = recorded.shared
    # The demo digest's reminders of the day, not the one three days ahead.
    assert reminders == [
        "event.todofy.demo-2",
        "todo.tasks.demo-1",
        "account.todofy.demo-3",
    ]
    assert shared["id"] == frozen["id"]
    headlines = reader_notes.headlines(shared, "2026-09-05T15:00:00Z")
    assert headlines is not None and headlines["items"]
