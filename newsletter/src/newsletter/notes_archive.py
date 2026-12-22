"""Copy the archive's materials and editions into the owner's notes.

The Notion journal (notion_journal.py) already holds what the newsletter
archives: material and edition identities, immutable body versions, frozen
chart bytes and which materials an edition used. This consumer renders each
entity's newest body as Markdown and sends it, with its properties as
attributes, to the notes application's ArchiveDocument, relayed by Todofy's
hooks host with the private digest's Basic credential. The notes application
keeps one document per key in the newsletter's own archive notebook and answers
``unchanged`` for a copy it already has. A researched material found again as
a bare lead keeps its latest research below the new lead.

SQLite stays the record. The copy is a mirror: nothing is read back, an
edit in the notes is replaced when the newsletter's content changes, and a
failed or refused copy never touches editions, delivery or the Notion outbox.
Each copy's input fingerprint is kept in ``notes_archive``; an entity is sent
again only when its fingerprint changes. Materials go first, so an edition's
list of materials can link their documents.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable, Mapping
import json
import logging
import re
import time
from typing import Any

import httpx
import ziyixi_tracing

import newsletter.contracts as contracts
import newsletter.diagnostics as diagnostics
import newsletter.notion_content as notion_content
import newsletter.notion_journal as notion_journal
import newsletter.todofy as newsletter_todofy
import newsletter.types as types

logger = logging.getLogger(__name__)

# Bumping it sends every copy again (the notes application answers
# ``unchanged`` for the ones whose rendering did not change).
FORMAT = "notes-archive/2"
MAX_KEY = 300
MAX_MARKDOWN = 190_000
MAX_ATTRIBUTE = 2_000
OUTCOMES = frozenset({"created", "updated", "unchanged", "skipped"})
NOTE_ID = re.compile(r"[0-9]{14}-[0-9a-z]{7}\Z")
CHART = "chart.png"
# The notes application's limit for one image, decoded.
MAX_ASSET_BYTES = 1_536 * 1024
TRUNCATED = "（正文过长，此处截断；完整内容见 Newsletter 控制台。）"

# Characters Markdown (with the notes application's extensions: tags, math,
# marks, block references and attribute lists) could read as syntax.
_ESCAPE = re.compile(r"([\\`*_\[\]()<>#|~$=^{}])")
_LINE_START = re.compile(r"^(\s*)([-+]|[0-9]+[.)])(?=\s|$)", re.MULTILINE)
_HEADINGS = {"heading_1": "#", "heading_2": "##", "heading_3": "###"}
_CHART_LINE = re.compile(r"!\[.*?\]\(asset:chart\.png\)\n*")


def escape(text: str) -> str:
    """Plain text as Markdown that reads back as the same text."""
    text = _ESCAPE.sub(r"\\\1", text)
    return _LINE_START.sub(
        lambda m: m.group(1) + m.group(2)[:-1] + "\\" + m.group(2)[-1], text
    )


def _url(url: str) -> str:
    for raw, encoded in ((" ", "%20"), ("(", "%28"), (")", "%29")):
        url = url.replace(raw, encoded)
    return url.replace("<", "%3C").replace(">", "%3E")


def _plain(rich: object) -> str:
    if not isinstance(rich, list):
        return ""
    return "".join(
        str(item.get("text", {}).get("content", ""))
        for item in rich
        if isinstance(item, dict)
    )


def inline(rich: object) -> str:
    """A Notion rich-text list as Markdown, links kept."""
    parts = []
    for item in rich if isinstance(rich, list) else []:
        text = item.get("text", {}) if isinstance(item, dict) else {}
        content = str(text.get("content", ""))
        link = (text.get("link") or {}).get("url")
        if isinstance(link, str) and link:
            label = escape(content.replace("\n", " "))
            parts.append(f"[{label}]({_url(link)})")
        else:
            parts.append(escape(content))
    return "".join(parts)


def block_markdown(block: types.Payload) -> str:
    """One projected Notion block as Markdown; empty when it has no text."""
    kind = str(block.get("type", ""))
    body = block.get(kind, {})
    if not isinstance(body, dict):
        return ""
    if kind == notion_content.CHART_PLACEHOLDER:
        caption = escape(_plain(body.get("caption")).replace("\n", " "))
        return f"![{caption}](asset:{CHART})"
    text = inline(body.get("rich_text"))
    if not text.strip():
        return ""
    if kind in _HEADINGS:
        return _HEADINGS[kind] + " " + text.replace("\n", " ")
    if kind == "bulleted_list_item":
        return "- " + text.replace("\n", "\n  ")
    if kind == "numbered_list_item":
        return "1. " + text.replace("\n", "\n   ")
    if kind == "quote":
        return "> " + text.replace("\n", "\n> ")
    return text


def body_markdown(blocks: list[types.Payload]) -> str:
    """Blocks as Markdown paragraphs, cut at a block when too long."""
    parts: list[str] = []
    size = 0
    for block in blocks:
        part = block_markdown(block)
        if not part:
            continue
        if size + len(part) + 2 > MAX_MARKDOWN:
            parts.append(TRUNCATED)
            break
        parts.append(part)
        size += len(part) + 2
    return "\n\n".join(parts)


def value(prop: object) -> str:
    """A projected Notion property's value as text; empty when unset."""
    if not isinstance(prop, dict):
        return ""
    for kind in ("title", "rich_text"):
        if kind in prop:
            return _plain(prop[kind])
    if "select" in prop:
        return str((prop["select"] or {}).get("name", ""))
    if "multi_select" in prop:
        return "、".join(
            str(item.get("name", ""))
            for item in prop["multi_select"] or []
            if isinstance(item, dict)
        )
    if "date" in prop:
        return str((prop["date"] or {}).get("start", ""))
    if "url" in prop:
        return str(prop["url"] or "")
    if "checkbox" in prop:
        return "true" if prop["checkbox"] else "false"
    if "number" in prop:
        number = prop["number"]
        return "" if number is None else str(number)
    return ""


def _attributes(pairs: dict[str, str]) -> dict[str, str]:
    return {name: text[:MAX_ATTRIBUTE] for name, text in pairs.items() if text}


def _header(rows: list[list[tuple[str, str]]]) -> str:
    lines = []
    for row in rows:
        shown = [f"{label}：{text}" for label, text in row if text]
        if shown:
            lines.append("> " + " · ".join(shown))
    return "\n".join(lines)


def archive_key(key: str) -> str:
    """The journal key, or its hash when longer than the notes allow."""
    if len(key) <= MAX_KEY:
        return key
    return "sha256:" + contracts.content_hash(key)


def _title(properties: types.Payload, fallback: str) -> str:
    title = " ".join(value(properties.get("title")).split())
    return title[:200] or fallback


def _research(blocks: list[types.Payload]) -> list[types.Payload]:
    """A material body's research section; empty when it is only a lead."""
    for index, block in enumerate(blocks):
        heading = block.get("heading_2")
        if isinstance(heading, dict) and (
            _plain(heading.get("rich_text")) == notion_content.RESEARCH_HEADING
        ):
            return blocks[index:]
    return []


def material_blocks(bodies: list[str]) -> list[types.Payload]:
    """The newest of a material's bodies, with the latest research there is.

    Discovery may report a researched page again. That body holds only the
    newly worded lead, and the copy must not lose the research to it.
    """
    newest: list[types.Payload] = json.loads(bodies[-1])
    if _research(newest):
        return newest
    older = (_research(json.loads(body)) for body in reversed(bodies[:-1]))
    return newest + next((blocks for blocks in older if blocks), [])


def material_request(
    entity: types.Payload, blocks: list[types.Payload], published: bool
) -> types.Payload:
    """One material's copy: its body under a header of its columns."""
    properties = json.loads(entity["properties"])
    fixture = value(properties.get("fixture")) == "true"
    progress = "已刊出" if published else value(properties.get("progress"))
    first_seen = value(properties.get("first_seen"))
    url = value(properties.get("url"))
    columns = {
        "category": value(properties.get("category")),
        "material-type": value(properties.get("material_type")),
        "progress": progress,
        "access-scope": value(properties.get("access_scope")),
        "published-at": value(properties.get("published_at")),
        "first-seen": first_seen,
    }
    header = _header(
        [
            [
                ("领域", columns["category"]),
                ("类型", columns["material-type"]),
                ("采编进度", progress),
                ("已读范围", columns["access-scope"]),
            ],
            [
                ("发表", columns["published-at"]),
                ("首次发现", first_seen),
                ("发表状态", value(properties.get("publication_status"))),
            ],
            [("作者", escape(value(properties.get("authors"))))],
            [("机构", escape(value(properties.get("affiliations"))))],
            [("刊会／发布方", escape(value(properties.get("venue"))))],
            [("原始链接", f"[{escape(url)}]({_url(url)})" if url else "")],
        ]
    )
    body = body_markdown(blocks)
    return {
        "key": archive_key(entity["key"]),
        "title": _title(properties, "未命名材料"),
        "folders": [
            "材料（测试）" if fixture else "材料",
            *([first_seen[:7]] if first_seen else []),
        ],
        "markdown": "\n\n".join(part for part in (header, body) if part),
        "attributes": _attributes(
            {
                "kind": "material",
                **columns,
                "url": url,
                "directions": value(properties.get("direction")),
                "fixture": "true" if fixture else "",
            }
        ),
    }


def edition_request(
    entity: types.Payload,
    version: types.Payload,
    materials: list[tuple[str, str]],
) -> types.Payload:
    """One edition's copy, its chart and links to its materials' documents.

    ``materials`` holds (document ID, title) of the materials the edition
    used whose copies exist.
    """
    properties = json.loads(entity["properties"])
    issue_date = value(properties.get("issue_date"))
    edition_type = value(properties.get("edition_type"))
    fixture = value(properties.get("fixture")) == "true" or (
        edition_type == "测试"
    )
    tokens = value(properties.get("tokens"))
    header = _header(
        [
            [
                ("日期", issue_date),
                ("类型", edition_type),
                ("投递", value(properties.get("delivery"))),
            ],
            [
                ("栏目", value(properties.get("categories"))),
                ("用量", f"{tokens} tokens" if tokens else ""),
            ],
        ]
    )
    parts = [header, body_markdown(json.loads(version["blocks"]))]
    if materials:
        lines = ["## 本期材料"]
        for document_id, title in materials:
            anchor = title.replace('"', "”").replace("\\", "＼")
            lines.append(f'- (({document_id} "{anchor}"))')
        parts.append("\n\n".join([lines[0], "\n".join(lines[1:])]))
    chart = str(version.get("chart") or "")
    markdown = "\n\n".join(part for part in parts if part)
    request: types.Payload = {
        "key": archive_key(entity["key"]),
        "title": _title(properties, issue_date or "未命名简报"),
        "folders": [
            "简报（测试）" if fixture else "简报",
            *([issue_date[:7]] if issue_date else []),
        ],
        "markdown": markdown,
        "attributes": _attributes(
            {
                "kind": "edition",
                "issue-date": issue_date,
                "edition-type": edition_type,
                "delivery": value(properties.get("delivery")),
                "categories": value(properties.get("categories")),
                "edition-id": value(properties.get("edition_id")),
                "run-id": value(properties.get("run_id")),
                "tokens": tokens,
                "contains-personal": value(properties.get("contains_personal")),
            }
        ),
    }
    if f"(asset:{CHART})" in markdown:
        if chart and len(chart) * 3 // 4 <= MAX_ASSET_BYTES:
            request["assets"] = [{"name": CHART, "data_base64": chart}]
        else:
            request["markdown"] = _CHART_LINE.sub("", markdown).strip()
    return request


class ArchiveDeferredError(Exception):
    """The copy can be sent again later (``retry_after`` seconds)."""

    def __init__(self, code: str, retry_after: float | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after


class ArchiveRefusedError(Exception):
    """The notes application refused this input; it fails the same again."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class TodofyArchive:
    """ArchiveDocument through Todofy's hooks host and its Basic credential."""

    def __init__(
        self,
        base_url: str,
        username: str,
        password: str,
        *,
        timeout: float = 60,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._origin = newsletter_todofy.validate_todofy_configuration(
            base_url, username, password
        )
        self._auth = httpx.BasicAuth(username, password)
        self._timeout = timeout
        self._transport = transport

    async def archive(self, request: types.Payload) -> types.Payload:
        """Send one copy; answer its document ID and outcome."""
        try:
            with ziyixi_tracing.call("todofy") as attempt:
                async with (
                    asyncio.timeout(self._timeout + 5),
                    httpx.AsyncClient(
                        auth=self._auth,
                        transport=self._transport,
                        timeout=self._timeout,
                        follow_redirects=False,
                        trust_env=False,
                        headers={"Accept": "application/json"},
                    ) as client,
                ):
                    response = await client.post(
                        self._origin + "/api/newsletter/archive",
                        content=json.dumps(
                            request, ensure_ascii=False
                        ).encode(),
                        headers={
                            "Content-Type": "application/json",
                            **attempt.headers,
                        },
                    )
                attempt.answered(response.status_code)
        except (httpx.HTTPError, TimeoutError):
            raise ArchiveDeferredError("notes_archive_unavailable") from None
        status = response.status_code
        if status in {400, 413}:
            raise ArchiveRefusedError(f"notes_archive_refused_{status}")
        if status == 429:
            raise ArchiveDeferredError(
                "notes_archive_limited", _retry_after(response)
            )
        if status != 200:
            raise ArchiveDeferredError(f"notes_archive_http_{status}")
        try:
            answer = response.json()
            document_id = str(answer["document_id"])
            outcome = str(answer["outcome"])
        except (ValueError, KeyError, TypeError):
            raise ArchiveDeferredError("notes_archive_invalid_answer") from None
        if outcome not in OUTCOMES or not NOTE_ID.match(document_id):
            raise ArchiveDeferredError("notes_archive_invalid_answer")
        return {"document_id": document_id, "outcome": outcome}


def _retry_after(response: httpx.Response) -> float | None:
    header = response.headers.get("retry-after", "")
    return float(header) if header.isdigit() else None


def related_keys(
    links: Iterable[Mapping[str, Any]],
) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
    """Each edition's materials and each material's editions, by key."""
    materials: dict[str, list[str]] = {}
    editions: dict[str, list[str]] = {}
    for row in links:
        materials.setdefault(row["edition_key"], []).append(row["material_key"])
        editions.setdefault(row["material_key"], []).append(row["edition_key"])
    return materials, editions


def fingerprint(
    entity: Mapping[str, Any],
    related: list[str],
    copies: Mapping[str, tuple[str, str]],
) -> str:
    """The input of one entity's copy: a stored copy with another is old."""
    if entity["kind"] == "edition":
        links: list[Any] = sorted(
            [key, *copies[key]] for key in related if key in copies
        )
    else:
        links = sorted(related)
    return contracts.content_hash(
        [
            FORMAT,
            entity["kind"],
            entity["properties"],
            entity["digest"],
            links,
        ]
    )


def material_copies(
    entities: Iterable[Mapping[str, Any]],
) -> dict[str, tuple[str, str]]:
    """Materials with a document: key → (document ID, title)."""
    return {
        row["key"]: (
            row["document_id"],
            _title(json.loads(row["properties"]), "未命名材料"),
        )
        for row in entities
        if row["kind"] == "material"
        and row["document_id"]
        and NOTE_ID.match(row["document_id"])
    }


class NotesArchive:
    """Send changed journal entities to the notes archive, one at a time."""

    SCAN_SECONDS = 60.0
    RETRY_BASE_SECONDS = 60.0
    RETRY_MAX_SECONDS = 6 * 3600.0
    REFUSED_RETRY_SECONDS = 86_400.0

    def __init__(
        self,
        journal: notion_journal.NotionJournal,
        relay: TodofyArchive,
        *,
        clock: Any = time.time,
    ) -> None:
        self.journal, self.relay, self.clock = journal, relay, clock
        journal.execute("""
            CREATE TABLE IF NOT EXISTS notes_archive (
                key TEXT PRIMARY KEY,
                input TEXT NOT NULL DEFAULT '',
                document_id TEXT NOT NULL DEFAULT '',
                outcome TEXT NOT NULL DEFAULT '',
                attempts INTEGER NOT NULL DEFAULT 0,
                retry_at REAL NOT NULL DEFAULT 0,
                error TEXT NOT NULL DEFAULT '',
                updated_at REAL NOT NULL DEFAULT 0)
        """)
        self._queue: list[str] = []
        self._next_scan = 0.0
        self._held = False

    def _entities(self) -> list[types.Payload]:
        return self.journal.rows(
            "SELECT e.key AS key, e.kind AS kind, e.properties AS properties,"
            " (SELECT v.digest FROM notion_versions v WHERE v.entity_key=e.key"
            "  ORDER BY v.seq DESC LIMIT 1) AS digest,"
            " a.input AS sent, a.retry_at AS retry_at,"
            " a.document_id AS document_id"
            " FROM notion_entities e"
            " LEFT JOIN notes_archive a ON a.key=e.key"
        )

    def _related(self) -> tuple[dict[str, list[str]], dict[str, list[str]]]:
        return related_keys(
            self.journal.rows(
                "SELECT edition_key, material_key FROM notion_links"
            )
        )

    def scan(self) -> int:
        """Queue the changed entities that are due, materials first."""
        now = self.clock()
        entities = self._entities()
        materials, editions = self._related()
        copies = material_copies(entities)
        due = [
            entity
            for entity in entities
            if entity["digest"]
            and float(entity["retry_at"] or 0) <= now
            and entity["sent"]
            != fingerprint(
                entity,
                (materials if entity["kind"] == "edition" else editions).get(
                    entity["key"], []
                ),
                copies,
            )
        ]
        first = sorted(e["key"] for e in due if e["kind"] == "material")
        later = sorted(e["key"] for e in due if e["kind"] == "edition")
        # An edition waits while materials it may link are still due; the
        # next scan follows right after them.
        self._held = bool(first and later)
        if first:
            later = []
        self._queue = first + later
        return len(self._queue)

    def pending(self) -> int:
        """How many entities still differ from their copy (any retry time)."""
        entities = self._entities()
        materials, editions = self._related()
        copies = material_copies(entities)
        return sum(
            1
            for entity in entities
            if entity["digest"]
            and entity["sent"]
            != fingerprint(
                entity,
                (materials if entity["kind"] == "edition" else editions).get(
                    entity["key"], []
                ),
                copies,
            )
        )

    def _request(self, key: str) -> tuple[types.Payload, str] | None:
        entities = self._entities()
        entity = next((row for row in entities if row["key"] == key), None)
        if entity is None or not entity["digest"]:
            return None
        materials, editions = self._related()
        copies = material_copies(entities)
        related = (materials if entity["kind"] == "edition" else editions).get(
            key, []
        )
        current = fingerprint(entity, related, copies)
        if current == entity["sent"]:
            return None
        versions = self.journal.versions(key)
        if entity["kind"] == "edition":
            linked = sorted(
                (copies[item] for item in related if item in copies),
                key=lambda pair: pair[1],
            )
            request = edition_request(entity, versions[-1], linked)
        else:
            blocks = material_blocks([row["blocks"] for row in versions])
            request = material_request(entity, blocks, bool(related))
        return request, current

    def _record(self, key: str, **fields: Any) -> None:
        fields["updated_at"] = self.clock()
        names = ",".join(fields)
        marks = ",".join("?" for _ in fields)
        updates = ",".join(f"{name}=excluded.{name}" for name in fields)
        self.journal.execute(
            f"INSERT INTO notes_archive(key,{names}) VALUES(?,{marks}) "
            f"ON CONFLICT(key) DO UPDATE SET {updates}",
            (key, *fields.values()),
        )

    def _attempts(self, key: str) -> int:
        rows = self.journal.rows(
            "SELECT attempts FROM notes_archive WHERE key=?", (key,)
        )
        return int(rows[0]["attempts"]) if rows else 0

    async def step(self) -> bool:
        """Send at most one changed entity; False when there was none."""
        if not self._queue and (self._held or self.clock() >= self._next_scan):
            self.scan()
            self._next_scan = self.clock() + self.SCAN_SECONDS
        if not self._queue:
            return False
        key = self._queue.pop(0)
        with self.journal.store.deployment.activity(
            "notes_archive", required=False
        ) as admitted:
            if not admitted:
                self._queue.insert(0, key)
                return False
            prepared = self._request(key)
            if prepared is None:
                return True
            request, current = prepared
            attempts = self._attempts(key) + 1
            try:
                with ziyixi_tracing.step("notes.archive"):
                    answer = await self.relay.archive(request)
            except ArchiveRefusedError as exc:
                self._record(
                    key,
                    attempts=attempts,
                    retry_at=self.clock() + self.REFUSED_RETRY_SECONDS,
                    error=exc.code,
                )
                logger.warning("Notes archive refused a copy: %s", exc.code)
                return True
            except ArchiveDeferredError as exc:
                delay = exc.retry_after or min(
                    self.RETRY_MAX_SECONDS,
                    self.RETRY_BASE_SECONDS * 2 ** min(attempts - 1, 10),
                )
                self._record(
                    key,
                    attempts=attempts,
                    retry_at=self.clock() + delay,
                    error=exc.code,
                )
                logger.warning("Notes archive deferred: %s", exc.code)
                # The relay or the notes application is down: stop the batch.
                self._queue.clear()
                self._held = False
                self._next_scan = self.clock() + min(delay, self.SCAN_SECONDS)
                return False
            self._record(
                key,
                input=current,
                document_id=answer["document_id"],
                outcome=answer["outcome"],
                attempts=0,
                retry_at=0.0,
                error="",
            )
            # Editions that link this material may now list its document.
            self._held = self._held or request["attributes"]["kind"] == (
                "material"
            )
            return True

    def summary(self) -> types.Payload:
        """Counts for an operator: copies by outcome, errors and pending."""
        rows = self.journal.rows(
            "SELECT outcome, error, COUNT(*) AS n FROM notes_archive "
            "GROUP BY outcome, error"
        )
        outcomes: dict[str, int] = {}
        errors: dict[str, int] = {}
        for row in rows:
            if row["error"]:
                errors[row["error"]] = errors.get(row["error"], 0) + row["n"]
            elif row["outcome"]:
                outcomes[row["outcome"]] = (
                    outcomes.get(row["outcome"], 0) + row["n"]
                )
        return {
            "outcomes": outcomes,
            "errors": errors,
            "pending": self.pending(),
        }

    async def run(self) -> None:
        """Copy changed entities until cancelled."""
        while True:
            try:
                worked = await self.step()
            except asyncio.CancelledError:
                raise
            # A mirror's failure never reaches the newsletter's own work.
            except Exception as exc:  # noqa: BLE001
                diagnostics.record_failure(
                    logger, phase="notes_archive", error=exc
                )
                worked = False
            await asyncio.sleep(0.2 if worked else 10)


def configured(
    settings: Any, journal: notion_journal.NotionJournal | None
) -> NotesArchive | None:
    """The archive consumer when enabled and its journal and relay exist."""
    if getattr(settings, "notes_archive", "disabled") != "todofy":
        return None
    if journal is None or settings.todofy_backend != "todofy":
        logger.warning("notes_archive_unconfigured")
        return None
    return NotesArchive(
        journal,
        TodofyArchive(
            settings.todofy_base_url,
            settings.todofy_user,
            settings.todofy_password,
        ),
    )
