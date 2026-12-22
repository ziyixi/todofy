"""How the archive in the owner's notes stands, from Newsletter's records.

``notes_archive`` holds the outcome of every copy the archive consumer sent
(notes_archive.py); the journal holds what there is to copy. Both are read
from the console's snapshot and nothing here calls the notes application: a
copy counts as stored because its acknowledgement was recorded, and as
outdated by the fingerprint the consumer itself compares.
"""

from collections.abc import Iterable, Mapping
import json
from typing import Any, Protocol

import ziyixi_proto.newsletter.ui.v1.archive_copy_pb as copy_pb
import ziyixi_proto.newsletter.ui.v1.archive_status_pb as archive_pb
import ziyixi_proto.newsletter.ui.v1.run_pb as run_pb

import newsletter.console_views as views
import newsletter.notes_archive as notes_archive

MATERIAL_DAYS = 60
MAX_FAILED = 50
_STATE = copy_pb.ArchiveCopy_State
_JOURNAL = ("notion_entities", "notion_versions", "notion_links")
_OUTCOME = (
    "a.input AS sent, a.document_id AS document_id, a.outcome AS outcome, "
    "a.attempts AS attempts, a.retry_at AS retry_at, a.error AS error, "
    "a.updated_at AS updated_at "
)
_ENTITIES = (
    "SELECT e.key AS key, e.kind AS kind, e.properties AS properties, "
    "(SELECT v.digest FROM notion_versions v WHERE v.entity_key=e.key "
    "ORDER BY v.seq DESC LIMIT 1) AS digest, " + _OUTCOME + "FROM "
    "notion_entities e LEFT JOIN notes_archive a ON a.key=e.key"
)
# The same columns before the consumer first ran and created its table.
_UNSENT = _ENTITIES.replace(
    "LEFT JOIN notes_archive a ON a.key=e.key",
    "LEFT JOIN (SELECT NULL AS input, NULL AS document_id, NULL AS outcome, "
    "0 AS attempts, 0 AS retry_at, '' AS error, 0 AS updated_at) a ON 0",
)

Entity = dict[str, Any]


class Reads(Protocol):
    """The console's snapshot, as far as the archive reads it."""

    def has(self, *tables: str) -> bool:
        """Whether every table exists."""

    def rows(self, sql: str, args: Any = ()) -> list[Any]:
        """Every row of a fixed query."""


def _entities(snap: Reads, where: str = "", args: Any = ()) -> list[Entity]:
    if not snap.has(*_JOURNAL):
        return []
    sql = _ENTITIES if snap.has("notes_archive") else _UNSENT
    return [dict(row) for row in snap.rows(sql + where, args)]


def copy_of(
    entity: Mapping[str, Any] | None, current: str
) -> copy_pb.ArchiveCopy:
    """One record's copy; ``current`` is what a newest copy was made from."""
    if entity is None or not (entity["document_id"] or entity["error"]):
        return copy_pb.ArchiveCopy(state=_STATE.WAITING)
    if entity["error"]:
        return copy_pb.ArchiveCopy(
            state=_STATE.RETRYING,
            error_code=views.text(entity["error"]),
            attempt_count=views.int32(entity["attempts"]),
            next_retry_time=views.timestamp(entity["retry_at"]),
        )
    if entity["outcome"] == "skipped":
        state = _STATE.REMOVED
    elif entity["sent"] != current:
        state = _STATE.OUTDATED
    else:
        state = _STATE.STORED
    return copy_pb.ArchiveCopy(
        state=state, store_time=views.timestamp(entity["updated_at"])
    )


def edition_copy(snap: Reads, edition_id: str) -> copy_pb.ArchiveCopy:
    """One issue's copy, from its own rows and its materials'."""
    key = "edition:" + edition_id
    found = _entities(snap, " WHERE e.key=?", (key,))
    if not found:
        return copy_pb.ArchiveCopy(state=_STATE.WAITING)
    materials = _entities(
        snap,
        " WHERE e.key IN "
        "(SELECT material_key FROM notion_links WHERE edition_key=?)",
        (key,),
    )
    current = notes_archive.fingerprint(
        found[0],
        [row["key"] for row in materials],
        notes_archive.material_copies(materials),
    )
    return copy_of(found[0], current)


class Archive:
    """Every record's copy in one snapshot."""

    def __init__(self, snap: Reads) -> None:
        entities = _entities(snap)
        links = (
            snap.rows("SELECT edition_key,material_key FROM notion_links")
            if entities
            else []
        )
        materials, editions = notes_archive.related_keys(links)
        copies = notes_archive.material_copies(entities)
        self.materials_of = materials
        self.entities = {row["key"]: row for row in entities}
        self.copies = {
            row["key"]: copy_of(
                row,
                notes_archive.fingerprint(
                    row,
                    (materials if row["kind"] == "edition" else editions).get(
                        row["key"], []
                    ),
                    copies,
                ),
            )
            for row in entities
        }

    def edition(self, edition_id: str) -> copy_pb.ArchiveCopy:
        """An issue's copy; one the journal does not hold yet is waiting."""
        return self.copies.get(
            "edition:" + edition_id, copy_pb.ArchiveCopy(state=_STATE.WAITING)
        )

    def materials(self) -> list[archive_pb.ArchivedMaterial]:
        """Every material with its first day and its copy."""
        found = []
        for key, row in self.entities.items():
            if row["kind"] != "material":
                continue
            properties = json.loads(row["properties"])
            found.append(
                archive_pb.ArchivedMaterial(
                    title=views.text(
                        notes_archive.value(properties.get("title")), 300
                    ),
                    first_seen_date=notes_archive.value(
                        properties.get("first_seen")
                    )[:10],
                    copy=self.copies[key],
                )
            )
        return found


def counts(
    copies: Iterable[copy_pb.ArchiveCopy],
) -> archive_pb.ArchiveCounts:
    """Copies of one kind of record by how they stand."""
    by_state = dict.fromkeys(_STATE, 0)
    stored = []
    for copy in copies:
        by_state[copy.state] += 1
        if copy.store_time:
            stored.append(copy.store_time)
    return archive_pb.ArchiveCounts(
        stored_count=by_state[_STATE.STORED],
        waiting_count=by_state[_STATE.WAITING],
        outdated_count=by_state[_STATE.OUTDATED],
        retrying_count=by_state[_STATE.RETRYING],
        removed_count=by_state[_STATE.REMOVED],
        last_store_time=views.latest(stored),
    )


def material_days(
    materials: Iterable[archive_pb.ArchivedMaterial],
) -> list[archive_pb.ArchiveDay]:
    """The last days with materials, the newest first."""
    days: dict[str, list[int]] = {}
    for material in materials:
        if not material.first_seen_date or material.copy is None:
            continue
        day = days.setdefault(material.first_seen_date, [0, 0, 0])
        place = {_STATE.WAITING: 1, _STATE.RETRYING: 2}
        day[place.get(material.copy.state, 0)] += 1
    return [
        archive_pb.ArchiveDay(
            date=date,
            stored_count=stored,
            waiting_count=waiting,
            failed_count=failed,
        )
        for date, (stored, waiting, failed) in sorted(
            days.items(), reverse=True
        )[:MATERIAL_DAYS]
    ]


def failed(
    materials: Iterable[archive_pb.ArchivedMaterial],
) -> list[archive_pb.ArchivedMaterial]:
    """The materials whose last attempt failed, the oldest first."""
    found = [
        material
        for material in materials
        if material.copy and material.copy.state == _STATE.RETRYING
    ]
    return sorted(found, key=lambda each: each.first_seen_date)[:MAX_FAILED]


def dependency(
    snap: Reads, *, enabled: bool, edition_id: str | None = None
) -> run_pb.Dependency:
    """The archive as an external interface: one issue's copy, or all of them.

    Its calls are the copies sent so far. All of them are counted in SQL: the
    overview asks for this every time.
    """
    sent, wrong, last, error = 0, 0, None, ""
    if enabled and edition_id is not None:
        copy = edition_copy(snap, edition_id)
        sent = int(copy.state != _STATE.WAITING)
        wrong, last, error = (
            int(copy.state == _STATE.RETRYING),
            copy.store_time,
            copy.error_code,
        )
    elif enabled and snap.has("notes_archive"):
        found = snap.rows(
            "SELECT COUNT(*) AS sent, SUM(error!='') AS wrong, "
            "MAX(CASE WHEN error='' THEN updated_at END) AS last, "
            "(SELECT error FROM notes_archive WHERE error!='' "
            "ORDER BY updated_at DESC LIMIT 1) AS error FROM notes_archive"
        )[0]
        sent, wrong = found["sent"], found["wrong"] or 0
        last, error = found["last"], views.text(found["error"])
    return views.dependency(
        run_pb.Dependency_Kind.NOTES_ARCHIVE,
        calls=sent,
        failed=wrong,
        last=last,
        error_code=error,
        disabled=not enabled,
    )
