"""The notes archive copy, offline: synthetic journal rows and a fake relay.

Every material, edition and answer is synthetic; no request leaves the test.
The checks cover rendering, ordering, idempotent re-sends and backoff, not the
notes application's own behaviour (its tests live with its gateway).
"""

import asyncio
import base64
import dataclasses
import json

import httpx
import pytest

import newsletter.contracts as contracts
import newsletter.notes_archive as notes_archive
import newsletter.notion_content as newsletter_notion_content
import newsletter.notion_journal as notion_journal
import newsletter.settings as newsletter_settings
import newsletter.store as newsletter_store
import tests.support.notion_content as notion_content

ORIGIN = "https://todofy.example.test"
USER = "synthetic-user"
PASSWORD = "synthetic-password-0123456789"
MATERIAL = "material:offline-fixture"
EDITION = "edition:edition-fixture"


class FakeNotes:
    """The relay's answers: one document per key, like ArchiveDocument."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.bodies: list[dict] = []
        self.documents: dict[str, tuple[str, str]] = {}
        self.fail: list[httpx.Response] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.fail:
            return self.fail.pop(0)
        body = json.loads(request.content)
        self.bodies.append(body)
        digest = contracts.content_hash(body)
        known = self.documents.get(body["key"])
        if known is None:
            document = f"20260907120000-{len(self.documents):07d}"
            outcome = "created"
        else:
            document = known[0]
            outcome = "unchanged" if known[1] == digest else "updated"
        self.documents[body["key"]] = (document, digest)
        return httpx.Response(
            200, json={"document_id": document, "outcome": outcome}
        )


class Clock:
    def __init__(self) -> None:
        self.now = 1_800_000_000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture
def rig(tmp_path, monkeypatch):
    async def no_network(*args, **kwargs):
        pytest.fail("An offline notes archive test made a real request")

    monkeypatch.setattr(
        httpx.AsyncHTTPTransport, "handle_async_request", no_network
    )
    store = newsletter_store.Store(tmp_path / "newsletter.sqlite3", "mock")
    journal = notion_journal.NotionJournal(store, include_personal=False)
    fake = FakeNotes()
    clock = Clock()
    archive = notes_archive.NotesArchive(
        journal,
        notes_archive.TodofyArchive(
            ORIGIN, USER, PASSWORD, transport=httpx.MockTransport(fake)
        ),
        clock=clock,
    )
    yield journal, archive, fake, clock
    store.close()


def material(**changes):
    return newsletter_notion_content.material_projection(
        notion_content.candidate(**changes),
        key=MATERIAL,
        first_seen=notion_content.DAY,
        run_id="offline-run",
        fixture=True,
    )


def edition(**changes):
    return newsletter_notion_content.edition_projection(
        notion_content.edition(**changes), packets=[notion_content.packet()]
    )


async def drain(archive, limit=50):
    for sent in range(limit):
        if not await archive.step():
            return sent
    pytest.fail("The notes archive did not become idle")


def block(kind, text, url=None):
    item = {"type": "text", "text": {"content": text}}
    if url:
        item["text"]["link"] = {"url": url}
    return {"object": "block", "type": kind, kind: {"rich_text": [item]}}


def test_escape_keeps_text_literal():
    text = "a*b_c `d` [e](f) <g> #h |i| ~j~ $k$ =l= ^m^ {n} \\o"
    escaped = notes_archive.escape(text)
    assert all(f"\\{char}" in escaped for char in "*_`[]()<>#|~$=^{}")
    assert escaped.count("\\\\") == 1
    assert notes_archive.escape("- item\n  2. step\n+ x") == (
        "\\- item\n  2\\. step\n\\+ x"
    )
    assert notes_archive.escape("1-2 and a - b") == "1-2 and a - b"


def test_blocks_render_as_markdown():
    url = "https://example.org/a path(1)"
    rendered = [
        notes_archive.block_markdown(block(kind, "T"))
        for kind in (
            "heading_1",
            "heading_2",
            "heading_3",
            "bulleted_list_item",
            "numbered_list_item",
            "quote",
            "paragraph",
        )
    ]
    assert rendered == ["# T", "## T", "### T", "- T", "1. T", "> T", "T"]
    assert notes_archive.block_markdown(block("paragraph", "see [x]", url)) == (
        "[see \\[x\\]](https://example.org/a%20path%281%29)"
    )
    assert notes_archive.block_markdown(block("quote", "a\nb")) == "> a\n> b"
    assert notes_archive.block_markdown(block("paragraph", "  ")) == ""
    assert notes_archive.block_markdown({"type": "paragraph"}) == ""
    chart = {
        "object": "block",
        "type": newsletter_notion_content.CHART_PLACEHOLDER,
        newsletter_notion_content.CHART_PLACEHOLDER: {
            "caption": notion_content.rich("Figure [1]")
        },
    }
    assert notes_archive.block_markdown(chart) == (
        "![Figure \\[1\\]](asset:chart.png)"
    )


def test_long_bodies_stop_at_a_block(monkeypatch):
    monkeypatch.setattr(notes_archive, "MAX_MARKDOWN", 30)
    blocks = [block("paragraph", "x" * 10) for _ in range(5)]
    markdown = notes_archive.body_markdown(blocks)
    assert markdown.split("\n\n") == [
        "x" * 10,
        "x" * 10,
        notes_archive.TRUNCATED,
    ]


def test_long_keys_are_hashed():
    assert notes_archive.archive_key("material:a") == "material:a"
    long = "material:" + "a" * 400
    hashed = notes_archive.archive_key(long)
    assert hashed.startswith("sha256:") and len(hashed) == 71
    assert hashed == notes_archive.archive_key(long)


def test_material_request_lists_columns_and_body():
    projection = material()
    entity = {
        "key": MATERIAL,
        "properties": json.dumps(projection.properties),
    }
    blocks = projection.blocks
    request = notes_archive.material_request(entity, blocks, False)
    assert request["key"] == MATERIAL
    assert request["title"] == "Synthetic work with a defined comparison"
    assert request["folders"] == ["材料（测试）", "2026-09"]
    assert request["markdown"].startswith("> 领域：")
    assert "原始链接：[https://example.org/paper]" in request["markdown"]
    assert "## 发现线索" in request["markdown"]
    attributes = request["attributes"]
    assert attributes["kind"] == "material"
    assert attributes["fixture"] == "true"
    assert attributes["url"] == "https://example.org/paper"
    assert attributes["first-seen"] == notion_content.DAY
    assert all(value for value in attributes.values())
    published = notes_archive.material_request(entity, blocks, True)
    assert published["attributes"]["progress"] == "已刊出"


def test_edition_request_carries_chart_and_links():
    projection = edition()
    entity = {"key": EDITION, "properties": json.dumps(projection.properties)}
    chart = base64.b64encode(projection.chart_png).decode()
    version = {"blocks": json.dumps(projection.blocks), "chart": chart}
    linked = [("20260907120000-0000000", 'A "quoted" \\ title')]
    request = notes_archive.edition_request(entity, version, linked)
    assert request["folders"] == ["简报", "2026-09"]
    assert request["title"].startswith(notion_content.DAY + "｜")
    assert request["assets"] == [{"name": "chart.png", "data_base64": chart}]
    assert request["markdown"].count("(asset:chart.png)") == 1
    assert request["markdown"].endswith(
        '## 本期材料\n\n- ((20260907120000-0000000 "A ”quoted” ＼ title"))'
    )
    assert "PRIVATE" not in json.dumps(request, ensure_ascii=False)
    assert request["attributes"]["kind"] == "edition"
    assert request["attributes"]["edition-id"] == "edition-fixture"
    assert "contains-personal" in request["attributes"]
    for missing in ("", "A" * (notes_archive.MAX_ASSET_BYTES * 4 // 3 + 8)):
        bare = notes_archive.edition_request(
            entity, {**version, "chart": missing}, []
        )
        assert "assets" not in bare
        assert "asset:" not in bare["markdown"]
        assert "本期材料" not in bare["markdown"]


async def test_materials_go_first_and_editions_link_them(rig):
    journal, archive, fake, _ = rig
    journal.enqueue("edition", edition())
    journal.enqueue("material", material())
    journal.link(EDITION, MATERIAL)
    assert archive.pending() == 2
    assert await drain(archive) == 2
    assert [body["key"] for body in fake.bodies] == [MATERIAL, EDITION]
    material_id = fake.documents[MATERIAL][0]
    assert f"(({material_id} " in fake.bodies[1]["markdown"]
    assert fake.bodies[0]["attributes"]["progress"] == "已刊出"
    request = fake.requests[0]
    assert request.url == ORIGIN + "/api/newsletter/archive"
    assert request.headers["content-type"] == "application/json"
    assert (
        request.headers["authorization"]
        == "Basic " + base64.b64encode(f"{USER}:{PASSWORD}".encode()).decode()
    )
    assert archive.pending() == 0
    assert archive.summary() == {
        "outcomes": {"created": 2},
        "errors": {},
        "pending": 0,
    }
    # Nothing changed: no request at all, also after a new scan.
    archive._next_scan = 0
    assert await drain(archive) == 0
    assert len(fake.requests) == 2


async def test_changes_while_copying_still_need_their_own_receipt(
    rig, monkeypatch
):
    journal, archive, fake, _ = rig
    journal.enqueue("material", material())
    send = archive.relay.archive

    async def changed(request):
        reply = await send(request)
        journal.enqueue(
            "material", material(summary="New version while copying.")
        )
        return reply

    with monkeypatch.context() as patch:
        patch.setattr(archive.relay, "archive", changed)
        assert await archive.step()
    assert await drain(archive) == 1
    assert len(fake.bodies) == 2
    assert "New version while copying." in fake.bodies[-1]["markdown"]


async def test_one_refused_copy_leaves_the_next_ready(rig):
    journal, archive, fake, _ = rig
    journal.enqueue("material", material())
    next_key = MATERIAL + "-next"
    journal.enqueue("material", dataclasses.replace(material(), key=next_key))
    fake.fail.append(httpx.Response(413))
    assert await archive.step()
    assert await archive.step()
    assert [body["key"] for body in fake.bodies] == [next_key]


async def test_unexpected_copy_error_does_not_stop_the_loop(rig, monkeypatch):
    _, archive, _, _ = rig
    attempts = 0
    pauses = []

    async def interrupted():
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise RuntimeError("synthetic failure")
        raise asyncio.CancelledError

    async def pause(delay):
        pauses.append(delay)

    monkeypatch.setattr(archive, "step", interrupted)
    monkeypatch.setattr(notes_archive.asyncio, "sleep", pause)
    with pytest.raises(asyncio.CancelledError):
        await archive.run()
    assert attempts == 2
    assert pauses == [10]


async def test_a_new_version_is_sent_again(rig):
    journal, archive, fake, _ = rig
    journal.enqueue("material", material())
    await drain(archive)
    journal.enqueue("material", material(summary="A revised synthetic body."))
    archive._next_scan = 0
    assert await drain(archive) == 1
    assert [body["key"] for body in fake.bodies] == [MATERIAL, MATERIAL]
    assert "A revised synthetic body." in fake.bodies[1]["markdown"]
    assert archive.summary()["outcomes"] == {"updated": 1}


async def test_a_researched_material_found_again_keeps_its_research(rig):
    journal, archive, fake, _ = rig

    def found(evidence=None, **changes):
        return newsletter_notion_content.material_projection(
            notion_content.candidate(**changes),
            key=MATERIAL,
            first_seen=notion_content.DAY,
            run_id="offline-run",
            evidence=evidence,
            progress="已研究" if evidence else "候选",
        )

    packet = notion_content.packet()
    packet["content"]["body"] = "Synthetic first findings."
    packet["content"]["sources"][0]["access_scope"] = "full_text"
    packet["content"]["sources"][0]["url"] = notion_content.candidate()["url"]
    packet["content_hash"] = contracts.content_hash(packet["content"])
    journal.enqueue("material", found())
    journal.enqueue("material", found([packet]))
    await drain(archive)
    researched = fake.bodies[-1]
    assert researched["attributes"]["access-scope"] == "全文"
    # The next day's discovery reports the same page in other words.
    journal.enqueue("material", found(summary="A reworded synthetic lead."))
    archive._next_scan = 0
    assert await drain(archive) == 1
    again = fake.bodies[-1]
    assert again["attributes"] == researched["attributes"]
    assert "A reworded synthetic lead." in again["markdown"]
    _, _, research = researched["markdown"].partition("## 关联研究记录")
    assert "Synthetic first findings." in research
    assert again["markdown"].count("## 发现线索") == 1
    assert again["markdown"].endswith("## 关联研究记录" + research)
    # New research replaces the earlier one, as any newer body does.
    packet["content"]["body"] = "Synthetic second findings."
    packet["content_hash"] = contracts.content_hash(packet["content"])
    journal.enqueue(
        "material", found([packet], summary="A reworded synthetic lead.")
    )
    archive._next_scan = 0
    assert await drain(archive) == 1
    assert "Synthetic second findings." in fake.bodies[-1]["markdown"]
    assert "Synthetic first findings." not in fake.bodies[-1]["markdown"]


async def test_an_edition_is_sent_again_when_a_material_gets_its_copy(rig):
    journal, archive, fake, clock = rig
    journal.enqueue("material", material())
    journal.enqueue("edition", edition())
    journal.link(EDITION, MATERIAL)
    fake.fail.append(httpx.Response(400, json={"error": "invalid_request"}))
    assert await drain(archive) == 2
    # The refused material waits a day; the edition went without its link.
    assert [body["key"] for body in fake.bodies] == [EDITION]
    assert "本期材料" not in fake.bodies[0]["markdown"]
    assert archive.summary()["errors"] == {"notes_archive_refused_400": 1}
    clock.now += notes_archive.NotesArchive.REFUSED_RETRY_SECONDS
    archive._next_scan = 0
    assert await drain(archive) == 2
    assert [body["key"] for body in fake.bodies] == [EDITION, MATERIAL, EDITION]
    assert "本期材料" in fake.bodies[2]["markdown"]


async def test_an_unavailable_relay_stops_the_batch_and_backs_off(rig):
    journal, archive, fake, clock = rig
    journal.enqueue("material", material())
    journal.enqueue("edition", edition())
    fake.fail.append(httpx.Response(503, json={"error": "unavailable"}))
    assert await archive.step() is False
    assert len(fake.requests) == 1 and not fake.bodies
    row = journal.rows("SELECT * FROM notes_archive")[0]
    assert row["error"] == "notes_archive_http_503"
    assert row["retry_at"] == clock.now + 60
    # Not due yet: nothing is sent before the retry time.
    clock.now += 59
    assert await drain(archive) == 0
    fake.fail.append(httpx.Response(502))
    clock.now += 1
    assert await archive.step() is False
    row = journal.rows("SELECT * FROM notes_archive")[0]
    assert row["attempts"] == 2 and row["retry_at"] == clock.now + 120
    clock.now += 120
    assert await drain(archive) == 2
    assert archive.summary()["errors"] == {}


async def test_the_daily_limit_waits_for_the_relay_answer(rig):
    journal, archive, fake, clock = rig
    journal.enqueue("material", material())
    fake.fail.append(
        httpx.Response(
            429, json={"error": "rate_limited"}, headers={"retry-after": "900"}
        )
    )
    assert await archive.step() is False
    row = journal.rows("SELECT * FROM notes_archive")[0]
    assert row["error"] == "notes_archive_limited"
    assert row["retry_at"] == clock.now + 900


@pytest.mark.parametrize(
    "answer",
    [
        {"document_id": "not-an-id", "outcome": "created"},
        {"document_id": "20260907120000-0000000", "outcome": "deleted"},
        {"outcome": "created"},
    ],
)
async def test_an_invalid_answer_is_deferred(rig, answer):
    journal, archive, fake, _ = rig
    journal.enqueue("material", material())
    fake.fail.append(httpx.Response(200, json=answer))
    assert await archive.step() is False
    row = journal.rows("SELECT * FROM notes_archive")[0]
    assert row["error"] == "notes_archive_invalid_answer"
    assert row["input"] == "" and row["document_id"] == ""


async def test_a_stopping_engine_sends_nothing(rig):
    journal, archive, fake, _ = rig
    journal.enqueue("material", material())
    journal.store.deployment.close_admission()
    assert await archive.step() is False
    assert not fake.requests
    journal.store.deployment.reopen_admission()
    assert await drain(archive) == 1


def test_the_configured_archive_copies_through_the_settings_relay(rig):
    journal, *_ = rig

    class Settings:
        todofy_base_url = ORIGIN
        todofy_user = USER
        todofy_password = PASSWORD

    archive = notes_archive.configured(Settings(), journal)
    assert isinstance(archive, notes_archive.NotesArchive)
    assert archive.journal is journal


def test_settings_accept_only_known_switch_values(settings, monkeypatch):
    monkeypatch.delenv("NEWSLETTER_NOTES_ARCHIVE", raising=False)
    assert newsletter_settings.Settings.from_env().notes_archive == "disabled"
    monkeypatch.setenv("NEWSLETTER_NOTES_ARCHIVE", "todofy")
    assert newsletter_settings.Settings.from_env().notes_archive == "todofy"
    with pytest.raises(ValueError, match="NEWSLETTER_NOTES_ARCHIVE"):
        dataclasses.replace(settings, notes_archive="notion").validate()
