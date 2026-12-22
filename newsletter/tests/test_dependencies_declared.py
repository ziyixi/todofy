"""The limits app.toml declares for the services the engine asks are the code's.

Each declared limit is the longest one of any call to that service, taken from
the call itself (docs/service-kit.md "Calling another service").
"""

import asyncio
import datetime
import pathlib
import tomllib

import httpx
import model_router_client as models
import pytest

import newsletter.editor as newsletter_editor
import newsletter.errors as errors
import newsletter.notes_archive as notes_archive
import newsletter.reader_notes as reader_notes
import newsletter.todofy as todofy
import newsletter.workflow.pipeline as pipeline

APP = pathlib.Path(__file__).resolve().parents[1] / "app.toml"
ORIGIN = ("https://todofy.example.com", "synthetic", "synthetic-password")


def declared(name):
    found = {
        item["id"]: item
        for item in tomllib.loads(APP.read_text())["dependencies"]
    }[name]
    return found["attempt_ms"] / 1000, found["deadline_ms"] / 1000


@pytest.fixture
def waits(monkeypatch):
    seen = []
    timeout = asyncio.timeout

    def recorded(delay):
        seen.append(delay)
        return timeout(delay)

    monkeypatch.setattr(asyncio, "timeout", recorded)
    return seen


async def test_a_model_turn_and_its_context(waits, tmp_path):
    asked = []

    async def router(call):
        asked.append(call.timeout_seconds)
        if call.path.endswith(":generate"):
            raise models.ModelRouterError("UNAVAILABLE")
        return models.HttpResult(200, b"{}")

    editor = newsletter_editor.ModelEditor(
        models.ModelClient(router),
        "synthetic",
        timeout_seconds=pipeline.CONTEXT_SECONDS,
    )
    schema = {
        "type": "object",
        "additionalProperties": False,
        "required": [],
        "properties": {},
    }
    with pytest.raises(errors.EditorError):
        await editor.execute("{}", schema, "Synthetic", tmp_path)
    assert (max(asked), max(waits)) == declared("model_router")


async def test_every_call_of_todofy(waits):
    asked = []

    def relay(request):
        asked.append(request.extensions["timeout"]["read"])
        raise httpx.ConnectError("Synthetic outage")

    transport = httpx.MockTransport(relay)
    with pytest.raises(notes_archive.ArchiveDeferredError):
        await notes_archive.TodofyArchive(*ORIGIN, transport=transport).archive(
            {}
        )
    await reader_notes.TodofyReaderNotes(
        *ORIGIN, transport=transport
    ).feedback()
    digest = todofy.Todofy(*ORIGIN, time_zone="UTC", transport=transport)
    await digest.fetch(datetime.datetime.now(datetime.UTC).date().isoformat())
    assert len(asked) >= 4
    assert (max(asked), max(waits)) == declared("todofy")
