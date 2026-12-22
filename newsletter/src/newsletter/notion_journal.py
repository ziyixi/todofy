"""The journal of what Newsletter archives, apart from its other records.

SQLite owns the identities of materials and editions and their immutable body
versions; notes_archive.py copies them to the owner's notes. The tables and the
block format keep the names they got when a Notion workspace was the archive.
This module makes no network call and cannot enqueue research or send mail.
"""

from __future__ import annotations

import base64
from collections.abc import Sequence
import json
from typing import Any
import urllib.parse as parse

import newsletter.contracts as contracts
import newsletter.notion_content as notion_content
import newsletter.store as newsletter_store
import newsletter.trigger as trigger
import newsletter.types as types
import newsletter.workflow.sources as sources


def material_aliases(candidate: types.Payload) -> list[str]:
    """Resolve identities; generic landing pages need a dated event key."""
    keys = sources.identity_keys(candidate)
    keys = {key for key in keys if not key.startswith("title:")}
    strong = {key for key in keys if key.startswith(("doi:", "arxiv:"))}
    if strong:
        # A broad topic such as "new architecture" does not identify a paper.
        keys = {key for key in keys if not key.startswith("event:")}
    if not strong:
        for key in list(keys):
            if key.startswith("url:") and parse.urlsplit(key[4:]).path.rstrip(
                "/"
            ) in {
                "",
                "/news",
                "/research",
                "/publications",
                "/papers",
                "/blog",
            }:
                keys.remove(key)
                event = str(candidate.get("event_key") or "")
                if sources.THREAD_KEY.fullmatch(event):
                    # A thread spans many developments, not one material.
                    event = ""
                event = event or str(candidate.get("published_at") or "")
                if event:
                    keys.add(key + "#event:" + event.casefold())
    if not keys:
        raise ValueError("notion_material_identity_missing")
    return sorted(
        keys,
        key=lambda key: (
            next(
                i
                for i, prefix in enumerate(("doi:", "arxiv:", "url:", "event:"))
                if key.startswith(prefix)
            ),
            key,
        ),
    )


class NotionJournal:
    """Own the archive's identities, body versions and import read models."""

    def __init__(
        self, store: newsletter_store.Store, *, include_personal: bool
    ) -> None:
        self.store = store
        self.include_personal = include_personal
        # A database from before 2026-12-22 has more columns in the first two
        # tables, all with defaults: the state of the retired Notion writer.
        # Nothing reads them.
        with store.lock:
            store.db.executescript("""
                CREATE TABLE IF NOT EXISTS notion_entities (
                    key TEXT PRIMARY KEY, kind TEXT NOT NULL,
                    properties TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS notion_versions (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    entity_key TEXT NOT NULL, digest TEXT NOT NULL,
                    blocks TEXT NOT NULL, chart TEXT NOT NULL,
                    UNIQUE(entity_key,digest),
                    FOREIGN KEY(entity_key) REFERENCES notion_entities(key));
                CREATE TABLE IF NOT EXISTS notion_aliases (
                    alias TEXT PRIMARY KEY, entity_key TEXT NOT NULL,
                    FOREIGN KEY(entity_key) REFERENCES notion_entities(key));
                CREATE TABLE IF NOT EXISTS notion_candidates (
                    run_id TEXT NOT NULL, candidate_id TEXT NOT NULL,
                    entity_key TEXT NOT NULL,
                    body TEXT NOT NULL, first_seen TEXT NOT NULL,
                    PRIMARY KEY(run_id,candidate_id));
                CREATE TABLE IF NOT EXISTS notion_imports (
                    kind TEXT NOT NULL, source_id TEXT NOT NULL,
                    digest TEXT NOT NULL, error TEXT NOT NULL DEFAULT '',
                    PRIMARY KEY(kind,source_id));
                CREATE TABLE IF NOT EXISTS notion_links (
                    edition_key TEXT NOT NULL, material_key TEXT NOT NULL,
                    PRIMARY KEY(edition_key,material_key));
            """)
        self._bind_audience()

    def _bind_audience(self) -> None:
        """Refuse to change whether archived editions hold personal parts.

        An archived body is frozen, so the two kinds would mix silently.
        """
        wanted = "true" if self.include_personal else "false"
        self.execute(
            "INSERT OR IGNORE INTO metadata "
            "VALUES('archive_include_personal',?)",
            (wanted,),
        )
        bound = self.rows(
            "SELECT value FROM metadata WHERE key='archive_include_personal'"
        )[0]["value"]
        if bound != wanted:
            raise ValueError(
                "Archive privacy changed; explicit migration required"
            )

    def rows(self, sql: str, args: tuple[Any, ...] = ()) -> list[types.Payload]:
        """Read journal rows under the shared database lock."""
        with self.store.lock:
            return [
                dict(row) for row in self.store.db.execute(sql, args).fetchall()
            ]

    def execute(self, sql: str, args: tuple[Any, ...] = ()) -> None:
        """Execute a local journal statement in a complete transaction."""
        with self.store.transaction():
            self.store.db.execute(sql, args)

    def exists(self, table: str) -> bool:
        """Check for optional historical tables without creating them."""
        return bool(
            self.rows(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                (table,),
            )
        )

    def bootstrap_time(self) -> str:
        """Return the durable boundary between historical and live imports."""
        self.execute(
            "INSERT OR IGNORE INTO metadata VALUES('notion_v2_bootstrap_at',?)",
            (newsletter_store.now(),),
        )
        return str(
            self.rows(
                "SELECT value FROM metadata WHERE key='notion_v2_bootstrap_at'"
            )[0]["value"]
        )

    def pending_candidates(self) -> list[types.Payload]:
        """Read a bounded batch of unacknowledged frozen candidate artifacts."""
        if not self.exists("workflow_artifacts"):
            return []
        return self.rows(
            "SELECT a.*,r.definition FROM workflow_artifacts a "
            "JOIN workflow_runs r ON r.id=a.run_id WHERE a.item_id='' "
            "AND NOT EXISTS(SELECT 1 FROM notion_imports i "
            "WHERE i.kind='candidates' AND i.source_id=a.id) "
            "ORDER BY a.rowid LIMIT 40"
        )

    def candidate(self, run_id: str, candidate_id: str) -> types.Payload | None:
        """Read a candidate's immutable snapshot within one run."""
        rows = self.rows(
            "SELECT * FROM notion_candidates WHERE run_id=? AND candidate_id=?",
            (run_id, candidate_id),
        )
        return rows[0] if rows else None

    def candidates(self, run_id: str) -> list[types.Payload]:
        """Read the material identities and snapshots belonging to one run."""
        return self.rows(
            "SELECT body,entity_key FROM notion_candidates WHERE run_id=?",
            (run_id,),
        )

    def first_seen(self, key: str, fallback: str) -> str:
        """Return the earliest archived timestamp for a material identity."""
        rows = self.rows(
            "SELECT MIN(first_seen) AS first_seen FROM notion_candidates "
            "WHERE entity_key=?",
            (key,),
        )
        return str(rows[0]["first_seen"] or fallback)

    def remember_candidate(
        self, run_id: str, candidate_id: str, key: str, body: str, first: str
    ) -> None:
        """Acknowledge a candidate after its idempotent projection enqueue."""
        self.execute(
            "INSERT OR IGNORE INTO notion_candidates VALUES(?,?,?,?,?)",
            (run_id, candidate_id, key, body, first),
        )

    def pending_research(self) -> list[types.Payload]:
        """Read complete research for candidates already in the journal."""
        if not self.exists("publication_units"):
            return []
        return self.rows(
            "SELECT u.* FROM publication_units u "
            "WHERE NOT EXISTS(SELECT 1 FROM notion_imports i "
            "WHERE i.kind='research' AND i.source_id=u.digest) "
            "AND EXISTS(SELECT 1 FROM notion_candidates c "
            "WHERE c.run_id=u.run_id) ORDER BY u.rowid LIMIT 20"
        )

    def editions_for_links(self) -> list[types.Payload]:
        """Read archived editions whose material relations may need repair."""
        return self.rows(
            "SELECT e.body,e.snapshot,w.run_id,n.key FROM editions e "
            "JOIN workflow_editions w ON w.edition_id=e.id "
            "JOIN notion_entities n ON n.key='edition:'||e.id "
            "WHERE e.state='ready'"
        )

    def pending_editions(self) -> list[types.Payload]:
        """Read ready editions with new or not-yet-imported update receipts."""
        return self.rows(
            "SELECT e.*,w.run_id FROM editions e "
            "LEFT JOIN workflow_editions w ON w.edition_id=e.id "
            "WHERE e.state='ready' AND NOT EXISTS("
            "SELECT 1 FROM notion_imports i WHERE i.kind='edition' "
            "AND i.source_id=e.id AND i.digest="
            "CASE WHEN json_valid(e.body) THEN "
            "CASE WHEN json_type(e.body,'$.updated_at')='text' "
            "THEN json_extract(e.body,'$.updated_at') ELSE 'invalid' END "
            "ELSE 'invalid' END) ORDER BY e.rowid LIMIT 20"
        )

    def figures(self, run_id: str) -> list[types.Payload]:
        """Read the charts frozen beside a run's draft, one per section."""
        if not run_id or not self.exists("publication_snapshots"):
            return []
        rows = self.rows(
            "SELECT json_extract(body,'$.figures') AS figures "
            "FROM publication_snapshots WHERE run_id=?",
            (run_id,),
        )
        return json.loads(rows[0]["figures"] or "[]") if rows else []

    def is_verification(self, edition_id: str) -> bool:
        """Report whether an edition has an explicit verification receipt."""
        return bool(
            self.rows(
                "SELECT 1 FROM verification_sends WHERE edition_id=?",
                (edition_id,),
            )
        )

    def is_daily_run(self, run_id: str, issue_date: str) -> bool:
        """Classify a run, preserving the pre-collection legacy behavior."""
        if not self.exists("collection_runs"):
            return True
        rows = self.rows(
            "SELECT request_key FROM collection_runs WHERE id=?", (run_id,)
        )
        return bool(
            rows and rows[0]["request_key"] in trigger.daily_keys(issue_date)
        )

    def link(self, edition_key: str, material_key: str) -> None:
        """Record an actually cited material relation idempotently."""
        self.execute(
            "INSERT OR IGNORE INTO notion_links VALUES(?,?)",
            (edition_key, material_key),
        )

    def identity(self, candidate: types.Payload) -> tuple[str, list[str]]:
        """Resolve compatible aliases without silently merging conflicts."""
        aliases = material_aliases(candidate)
        found = {
            row["entity_key"]
            for row in self.rows(
                "SELECT entity_key FROM notion_aliases WHERE alias IN ("
                + ",".join("?" for _ in aliases)
                + ")",
                tuple(aliases),
            )
        }
        if len(found) > 1:
            raise ValueError("notion_material_identity_conflict")
        if found:
            existing_aliases = {
                row["alias"]
                for row in self.rows(
                    "SELECT alias FROM notion_aliases WHERE entity_key=?",
                    (next(iter(found)),),
                )
            }
            for prefix in ("doi:", "arxiv:"):
                incoming = {key for key in aliases if key.startswith(prefix)}
                previous = {
                    key for key in existing_aliases if key.startswith(prefix)
                }
                if incoming and previous and incoming.isdisjoint(previous):
                    raise ValueError("notion_material_identity_conflict")
        return (
            next(iter(found))
            if found
            else "material:v1:" + contracts.content_hash(aliases[0]),
            aliases,
        )

    def enqueue(
        self,
        kind: str,
        projection: notion_content.Projection,
        aliases: Sequence[str] = (),
    ) -> None:
        """Atomically bind aliases and enqueue an immutable body version."""
        with self.store.transaction():
            old = self.store.db.execute(
                "SELECT kind,properties FROM notion_entities WHERE key=?",
                (projection.key,),
            ).fetchone()
            if old and old[0] != kind:
                raise ValueError("notion_entity_kind_conflict")
            if (
                kind == "edition"
                and self.store.db.execute(
                    "SELECT 1 FROM notion_versions "
                    "WHERE entity_key=? AND digest!=?",
                    (projection.key, projection.digest),
                ).fetchone()
            ):
                # Updating delivery columns must never mutate a frozen edition.
                raise ValueError("notion_frozen_edition_changed")
            properties = json.loads(
                contracts.canonical_json(projection.properties)
            )
            if old and kind == "material":
                previous = json.loads(old["properties"])
                for name in ("direction", "topics"):
                    names = {
                        item["name"]
                        for source in (previous, properties)
                        for item in source.get(name, {}).get("multi_select", [])
                    }
                    properties[name] = {
                        "multi_select": [
                            {"name": name} for name in sorted(names)
                        ]
                    }
                # Finding a material again never takes back what was done.
                for name, ranks in (
                    ("progress", ["候选", "继续跟进", "已研究", "已刊出"]),
                    ("access_scope", ["仅线索", "摘要", "全文"]),
                ):
                    reached = [
                        source.get(name, {})
                        .get("select", {})
                        .get("name", ranks[0])
                        for source in (previous, properties)
                    ]
                    properties[name] = {
                        "select": {"name": max(reached, key=ranks.index)}
                    }
                properties["fixture"] = {
                    "checkbox": all(
                        source.get("fixture", {}).get("checkbox", False)
                        for source in (previous, properties)
                    )
                }
                for name in (
                    "authors",
                    "affiliations",
                    "venue",
                    "publication_status",
                ):
                    if (
                        not properties.get(name, {}).get("rich_text")
                        and name in previous
                    ):
                        properties[name] = previous[name]
            self.store.db.execute(
                "INSERT INTO notion_entities(key,kind,properties) "
                "VALUES(?,?,?) "
                "ON CONFLICT(key) DO UPDATE SET properties=excluded.properties",
                (projection.key, kind, contracts.canonical_json(properties)),
            )
            self.store.db.execute(
                "INSERT OR IGNORE INTO notion_versions"
                "(entity_key,digest,blocks,chart) "
                "VALUES(?,?,?,?)",
                (
                    projection.key,
                    projection.digest,
                    contracts.canonical_json(projection.blocks),
                    base64.b64encode(projection.chart_png or b"").decode(),
                ),
            )
            for alias in aliases:
                old_alias = self.store.db.execute(
                    "SELECT entity_key FROM notion_aliases WHERE alias=?",
                    (alias,),
                ).fetchone()
                if old_alias and old_alias[0] != projection.key:
                    raise ValueError("notion_material_identity_conflict")
                self.store.db.execute(
                    "INSERT OR IGNORE INTO notion_aliases VALUES (?,?)",
                    (alias, projection.key),
                )

    def mark_import(
        self, kind: str, source_id: str, digest: str, error: str = ""
    ) -> None:
        """Record either a successful import or its safe diagnostic code."""
        self.execute(
            "INSERT INTO notion_imports VALUES(?,?,?,?) "
            "ON CONFLICT(kind,source_id) "
            "DO UPDATE SET digest=excluded.digest,error=excluded.error",
            (kind, source_id, digest, error),
        )

    def versions(self, key: str) -> list[types.Payload]:
        """Read immutable body versions in their append order."""
        return self.rows(
            "SELECT * FROM notion_versions WHERE entity_key=? ORDER BY seq",
            (key,),
        )
