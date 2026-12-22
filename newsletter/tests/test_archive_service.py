"""The service with the notes archive on: its consumers, guards and database."""

import asyncio
import base64
import dataclasses

import fastapi
import pytest

import newsletter.collection.instructions as instructions
import newsletter.editor as editor
import newsletter.lifecycle as lifecycle
import newsletter.notes_archive as notes_archive
import newsletter.notion_intake as notion_intake
import newsletter.notion_journal as notion_journal
import newsletter.preflight as preflight
import newsletter.settings as newsletter_settings
import newsletter.store as newsletter_store
import newsletter.worker as worker
import newsletter.workflow.pipeline as pipeline
import tests.support.content as sample
import tests.support.notion_content as notion_content


@pytest.fixture
def live(tmp_path, monkeypatch):
    async def checked(*args, **kwargs):
        return preflight.PreflightReport((), ())

    monkeypatch.setattr(preflight, "preflight", checked)
    sample.install(tmp_path / "content-config")
    return newsletter_settings.Settings(
        data_dir=tmp_path / "live",
        content_config_dir=tmp_path / "content-config",
        mode="live",
        editor_backend="codex",
        model_router_url="https://models.example.test",
        model_router_token="synthetic-token",
        notes_archive="todofy",
        todofy_backend="todofy",
        todofy_base_url="https://daily.example.test",
        todofy_user="synthetic-user",
        todofy_password="synthetic-password",
        editor_token="synthetic-editor-token-0001",
        send_token="synthetic-send-token-00002",
    )


def recorded(monkeypatch):
    """Let each consumer wait, and say when it started and stopped."""
    events = []

    def idle(name, store_of):
        async def run(self):
            events.append(name + "-start")
            try:
                await asyncio.Event().wait()
            finally:
                # The store is still open while a consumer stops.
                store_of(self).db.execute("SELECT 1")
                events.append(name + "-stop")

        return run

    for target, name, store_of in (
        (worker.Worker, "worker", lambda self: self.store),
        (
            notion_intake.NotionIntake,
            "intake",
            lambda self: self.journal.store,
        ),
        (
            notes_archive.NotesArchive,
            "archive",
            lambda self: self.journal.store,
        ),
    ):
        monkeypatch.setattr(target, "run", idle(name, store_of))
    return events


async def test_the_intake_and_the_copies_run_and_stop_before_the_store(
    live, monkeypatch
):
    events = recorded(monkeypatch)
    live.validate()
    app = fastapi.FastAPI()
    async with lifecycle.service_lifespan(
        app, settings=live, editor=editor.MockEditor()
    ):
        await asyncio.sleep(0)
        assert sorted(events) == [
            "archive-start",
            "intake-start",
            "worker-start",
        ]
        assert isinstance(app.state.notes_archive, notes_archive.NotesArchive)
    assert events[3:] == ["archive-stop", "intake-stop", "worker-stop"]


async def test_without_the_archive_nothing_is_journaled(live, monkeypatch):
    events = recorded(monkeypatch)
    app = fastapi.FastAPI()
    async with lifecycle.service_lifespan(
        app,
        settings=dataclasses.replace(live, notes_archive="disabled"),
        editor=editor.MockEditor(),
    ):
        await asyncio.sleep(0)
        assert events == ["worker-start"]
        assert app.state.notes_archive is None
        assert not app.state.store.db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='notion_entities'"
        ).fetchone()


def test_the_archive_needs_the_todofy_relay(live):
    live.validate()
    with pytest.raises(ValueError, match="requires the Todofy relay"):
        dataclasses.replace(live, todofy_backend="disabled").validate()
    with pytest.raises(ValueError, match="must be disabled or todofy"):
        dataclasses.replace(live, notes_archive="siyuan").validate()


async def test_another_audience_leaves_no_worker_running(live, monkeypatch):
    app = fastapi.FastAPI()
    async with lifecycle.service_lifespan(
        app, settings=live, start_worker=False
    ):
        pass

    async def forbidden(*args, **kwargs):
        pytest.fail("A consumer started before initialization completed")

    monkeypatch.setattr(worker.Worker, "run", forbidden)
    with pytest.raises(ValueError, match="explicit migration"):
        async with lifecycle.service_lifespan(
            app, settings=dataclasses.replace(live, archive_private=True)
        ):
            pytest.fail("Changed audience/privacy was silently adopted")


async def test_live_startup_ignores_the_offline_fixture_directions(
    live, monkeypatch, tmp_path
):
    legacy = tmp_path / "unreadable-legacy-directions"
    real_loader = instructions.load_instructions

    def guarded(directory):
        if directory == legacy:
            pytest.fail("Live startup read the offline fixture directions")
        return real_loader(directory)

    monkeypatch.setattr(instructions, "load_instructions", guarded)
    app = fastapi.FastAPI()
    async with lifecycle.service_lifespan(
        app,
        settings=dataclasses.replace(live, instructions_dir=legacy),
        start_worker=False,
    ):
        assert isinstance(app.state.worker.pipeline, pipeline.DagPipeline)


async def test_intake_run_imports_until_cancelled_and_survives_failures(
    store, monkeypatch
):
    journal = notion_journal.NotionJournal(store, include_personal=False)
    intake = notion_intake.NotionIntake(journal)
    results = [ValueError("synthetic"), 2, 0]
    waits = []

    def scan():
        result = results.pop(0)
        if isinstance(result, Exception):
            raise result
        return result

    async def sleep(seconds):
        waits.append(seconds)
        if not results:
            raise asyncio.CancelledError

    monkeypatch.setattr(intake, "scan", scan)
    monkeypatch.setattr(notion_intake.asyncio, "sleep", sleep)
    with pytest.raises(asyncio.CancelledError):
        await intake.run()
    assert waits == [60, 1, 60]


def test_a_database_of_the_retired_writer_is_used_as_it_is(tmp_path):
    # The two tables exactly as the last release that wrote to Notion made
    # them, with one material half written there and that release's metadata.
    store = newsletter_store.Store(tmp_path / "old.sqlite3", "live")
    material = notion_content.project_material()
    store.db.executescript("""
        CREATE TABLE notion_entities (
            key TEXT PRIMARY KEY, kind TEXT NOT NULL,
            page_id TEXT NOT NULL DEFAULT '',
            create_state TEXT NOT NULL DEFAULT 'new',
            properties TEXT NOT NULL,
            applied_hash TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '',
            retry_at REAL NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            progress_at REAL NOT NULL DEFAULT 0,
            unknown_since REAL NOT NULL DEFAULT 0,
            conflict TEXT NOT NULL DEFAULT '');
        CREATE TABLE notion_versions (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_key TEXT NOT NULL, digest TEXT NOT NULL,
            blocks TEXT NOT NULL, chart TEXT NOT NULL,
            upload_id TEXT NOT NULL DEFAULT '',
            upload_at REAL NOT NULL DEFAULT 0,
            state TEXT NOT NULL DEFAULT 'pending',
            offset INTEGER NOT NULL DEFAULT 0,
            pending_chunk TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '',
            unknown_since REAL NOT NULL DEFAULT 0,
            UNIQUE(entity_key,digest),
            FOREIGN KEY(entity_key) REFERENCES notion_entities(key));
        INSERT INTO notion_entities(key,kind,page_id,create_state,properties)
            VALUES('material:old','material','page','unknown','{}');
        INSERT INTO notion_versions(entity_key,digest,blocks,chart,state)
            VALUES('material:old','digest','[]','','appending');
        INSERT INTO metadata VALUES('notion_v2_destination','old-digest');
        INSERT INTO metadata
            VALUES('notion_v2_bootstrap_at','2026-09-07T12:00:00+00:00');
    """)
    before = [
        [tuple(row) for row in store.db.execute(f"SELECT * FROM {table}")]
        for table in ("notion_entities", "notion_versions")
    ]
    journal = notion_journal.NotionJournal(store, include_personal=False)
    assert before == [
        [tuple(row) for row in store.db.execute(f"SELECT * FROM {table}")]
        for table in ("notion_entities", "notion_versions")
    ]
    assert journal.bootstrap_time() == "2026-09-07T12:00:00+00:00"
    journal.enqueue("material", material)
    journal.enqueue("material", material)
    [version] = journal.versions(material.key)
    assert version["digest"] == material.digest
    assert version["chart"] == base64.b64encode(b"").decode()
    store.close()
