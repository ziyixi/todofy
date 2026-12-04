"""Independent Notion consumer that reads back unknown external outcomes.

It never imports mail/model clients. Provider failure cannot alter an edition or
its send state. The service owns one consumer; operator tools use the same lock.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import re
import time
import unicodedata
import urllib.parse as parse

import newsletter.adapters as adapters
import newsletter.contracts as contracts
import newsletter.diagnostics as diagnostics
import newsletter.notion_api as notion_api
import newsletter.notion_intake as notion_intake
import newsletter.notion_journal as notion_journal
import newsletter.types as types

logger = logging.getLogger(__name__)

# Labels the conflict diagnostic may copy from Notion or from an exception: a
# block or rich-text kind ("heading_2", "mention") or a fixed error code.
_LABEL = re.compile(r"[a-z][a-z0-9_]{0,39}\Z")
_CODE = re.compile(r"notion_[a-z_]{1,60}\Z")
DETAIL_LIMIT = 300
# Invisible format characters a copy or an editor may add or drop: soft
# hyphen, Arabic letter mark, zero-width and direction marks, embeddings and
# isolates, word joiner and invisible operators, byte order mark.
_NAMED_FORMAT = frozenset(
    {0x00AD, 0x061C, 0xFEFF}
    | set(range(0x200B, 0x2010))
    | set(range(0x202A, 0x202F))
    | set(range(0x2060, 0x2065))
    | set(range(0x2066, 0x206A))
)
# Text block kinds the projection writes; any other kind is a conflict.
_BODY_KINDS = frozenset(
    {
        "paragraph",
        "heading_1",
        "heading_2",
        "heading_3",
        "bulleted_list_item",
        "numbered_list_item",
        "quote",
    }
)


class BodyConflictError(ValueError):
    """A Notion page body that differs from the journal's frozen versions.

    ``detail`` says where and how, in safe terms only: block positions and
    counts, Notion block and rich-text kinds, which aspect differs (kind, text,
    link part, annotations), lengths, and whitespace or control code points.
    It never holds text, URLs or IDs (see ``body_difference``).
    """

    def __init__(self, detail: str) -> None:
        super().__init__("notion_remote_body_conflict")
        self.detail = detail


class UnresolvedConflictError(ValueError):
    """Conflict recovery cannot decide by reading; the cause stays as found.

    Raised for an unbound page or one whose versions are all written, where
    the quarantine came from identity or properties, not the body: the
    journal keeps the reason recorded when it first happened.
    """

    def __init__(self) -> None:
        super().__init__("notion_unresolved_projection_conflict")


def conflict_detail(error: BaseException) -> str:
    """The safe diagnostic stored with a quarantined entity.

    A ``BodyConflictError`` gives its comparison; a ``ValueError`` with a fixed
    ``notion_*`` code gives that code; anything else only its class name, as
    a ``KeyError`` or ``TypeError`` message may quote content.
    """
    message = str(error) if isinstance(error, ValueError) else ""
    reason = message if _CODE.fullmatch(message) else type(error).__name__
    if not _LABEL.fullmatch(reason.lower()) and not _CODE.fullmatch(reason):
        reason = "Exception"
    detail = "reason=" + reason
    if isinstance(error, BodyConflictError) and error.detail:
        detail += " " + error.detail
    return detail[:DETAIL_LIMIT]


def _label(value: object) -> str:
    return value if isinstance(value, str) and _LABEL.fullmatch(value) else "?"


def _char(text: str, index: int) -> str:
    """Name a character only if it cannot be content.

    Whitespace and control code points, a fixed list of invisible format
    characters and ASCII punctuation are named by code point; letters, digits
    and the rest are just "other". Format characters are listed, not taken by
    category, because Unicode tag characters (U+E0020-U+E007F, in subdivision
    flags) each spell an ASCII letter or digit.
    """
    if index >= len(text):
        return "end"
    character = text[index]
    if (
        unicodedata.category(character) in {"Cc", "Zs", "Zl", "Zp"}
        or ord(character) in _NAMED_FORMAT
        or (character.isascii() and not character.isalnum())
    ):
        return f"U+{ord(character):04X}"
    return "other"


def _text_difference(name: str, seen: str, wanted: str) -> str:
    """Lengths and the first differing offset of two strings, no content."""
    offset = next(
        (
            i
            for i, (a, b) in enumerate(zip(seen, wanted, strict=False))
            if a != b
        ),
        min(len(seen), len(wanted)),
    )
    return (
        f"{name} len={len(seen)}/{len(wanted)} at={offset} "
        f"char={_char(seen, offset)}/{_char(wanted, offset)}"
    )


def _link_difference(seen: str | None, wanted: str | None) -> str:
    """Which part of a link differs (scheme, host, path, query, fragment)."""
    if seen is None or wanted is None:
        return "link=" + ("missing" if seen is None else "unexpected")
    try:
        a, b = parse.urlsplit(seen), parse.urlsplit(wanted)
    except ValueError:
        # Hosts that do not parse (an unbalanced bracket, a full-width colon)
        # are still compared, as whole links.
        return _text_difference("link", seen, wanted)
    for part in ("scheme", "netloc", "path", "query", "fragment"):
        if getattr(a, part) != getattr(b, part):
            return _text_difference(
                "link_" + ("host" if part == "netloc" else part),
                getattr(a, part),
                getattr(b, part),
            )
    return _text_difference("link", seen, wanted)


def _runs_difference(
    name: str, seen: list[types.Payload], wanted: list[types.Payload]
) -> str:
    """Compare two rich-text signatures (runs of text and formatting)."""
    seen_text = "".join(run["text"] for run in seen)
    wanted_text = "".join(run["text"] for run in wanted)
    if seen_text != wanted_text:
        return _text_difference(name, seen_text, wanted_text)
    for a, b in zip(seen, wanted, strict=False):
        if a["format"]["link"] != b["format"]["link"]:
            return _link_difference(a["format"]["link"], b["format"]["link"])
        if a["format"]["annotations"] != b["format"]["annotations"]:
            keys = sorted(
                set(a["format"]["annotations"])
                ^ set(b["format"]["annotations"])
                | {
                    key
                    for key in a["format"]["annotations"]
                    if a["format"]["annotations"][key]
                    != b["format"]["annotations"].get(key)
                }
            )
            return "annotations=" + ",".join(_label(key) for key in keys)
        if a["text"] != b["text"]:
            break
    return f"{name}_runs={len(seen)}/{len(wanted)}"


def _block_difference(seen: types.Payload, wanted: types.Payload) -> str:
    """Name how one observed block signature differs from the expected one."""
    kind = _label(wanted.get("type"))
    if "unreadable" in seen:
        return f"kind={kind} unreadable={seen['unreadable']}"
    if seen.get("type") != wanted.get("type"):
        return f"kind={_label(seen.get('type'))}/{kind}"
    for name in ("text", "caption"):
        if seen.get(name) != wanted.get(name):
            return f"kind={kind} " + _runs_difference(
                name, seen.get(name, []), wanted.get(name, [])
            )
    differing = sorted(
        key
        for key in set(seen) | set(wanted)
        if seen.get(key) != wanted.get(key)
    )
    return f"kind={kind} " + "field=" + ",".join(_label(k) for k in differing)


def body_difference(
    observed: list[types.Payload],
    prefix: list[types.Payload],
    pending: list[types.Payload] | None = None,
) -> str:
    """Where an observed body first leaves the expected one, safely.

    ``prefix`` is what the journal knows is on the page and ``pending`` what
    an unacknowledged write would add. The answer has counts, the position of
    the first differing block and how it differs, never content.
    """
    pending = pending or []
    expected = prefix + pending
    detail = f"observed={len(observed)} expected={len(prefix)}+{len(pending)}"
    for index, (seen, wanted) in enumerate(
        zip(observed, expected, strict=False)
    ):
        if seen != wanted:
            try:
                how = _block_difference(seen, wanted)
            except (ValueError, KeyError, TypeError, AttributeError):
                # A shape the comparison cannot describe still has a place.
                how = f"kind={_label(wanted.get('type'))} aspect=unknown"
            return (detail + f" first={index} " + how)[:DETAIL_LIMIT]
    if len(observed) > len(expected):
        extra = observed[len(expected)]
        kind = _label(extra.get("type")) if "unreadable" not in extra else "?"
        return detail + f" first={len(expected)} extra kind={kind}"
    return detail + f" first={len(observed)} missing"


def _unreadable(block: object) -> str:
    """Why a Notion block has no body signature, as a safe label."""
    if not isinstance(block, dict) or not isinstance(block.get("type"), str):
        return "shape"
    kind = block["type"]
    body = block.get(kind)
    if not isinstance(body, dict):
        return "shape"
    if block.get("has_children") or body.get("children"):
        return "children"
    if kind == "image":
        return "image_" + _label(body.get("type"))
    for field in ("rich_text", "caption"):
        parts = body.get(field, [])
        for part in parts if isinstance(parts, list) else []:
            if isinstance(part, dict) and part.get("type", "text") != "text":
                # A mention also names its own kind (page, date, link_preview).
                rich = part.get("type")
                inner = part.get(rich) if isinstance(rich, str) else None
                subtype = inner.get("type") if isinstance(inner, dict) else None
                return (
                    "rich_"
                    + _label(rich)
                    + ("_" + _label(subtype) if subtype else "")
                )
    if kind not in _BODY_KINDS:
        return "type_" + _label(kind)
    return "shape"


def observed_signature(block: types.Payload) -> types.Payload:
    """A page block's signature, or a marker naming why it has none.

    The marker never equals an expected signature, so an unreadable block is
    still a conflict, now with a reason the diagnostic can name.
    """
    try:
        return block_signature(block)
    except (ValueError, KeyError, TypeError, AttributeError):
        return {"unreadable": _unreadable(block)}


def _link_signature(url: str | None) -> str | None:
    """Ignore what Notion's readback changes in a link, not distinct URLs.

    Two observed differences: colon escaping in query values (EUR-Lex's
    ``uri=CELEX:...`` reads back as ``uri=CELEX%3A...``), and a ``source``
    query parameter, which the API leaves out of the link it returns
    (``.../?source=example.com`` reads back without its query) although the
    page keeps it. A query left empty counts as none. Keep this readback
    equivalence narrow: no decoding of paths, separators, parameter names,
    fragments, plus signs, or reordering query parameters. The source
    blocks, their hashes and the actual outgoing links stay intact.
    """
    if url is None:
        return None
    base, fragment_mark, fragment = url.partition("#")
    path, _, query = base.partition("?")
    params = []
    for param in query.split("&"):
        name, equals, value = param.partition("=")
        if name == "source":
            continue
        params.append(
            name + equals + re.sub("%3a", ":", value, flags=re.IGNORECASE)
        )
    query = "&".join(params)
    return path + ("?" + query if query else "") + fragment_mark + fragment


def _rich_text(parts: list[types.Payload]) -> list[types.Payload]:
    result: list[types.Payload] = []
    for part in parts:
        if part.get("type", "text") != "text":
            raise ValueError("notion_remote_body_conflict")
        text = part["text"]
        annotations = {
            key: value
            for key, value in part.get("annotations", {}).items()
            if value and not (key == "color" and value == "default")
        }
        formatting = {
            "link": _link_signature((text.get("link") or {}).get("url")),
            "annotations": annotations,
        }
        if result and result[-1]["format"] == formatting:
            result[-1]["text"] += text["content"]
        else:
            result.append({"text": text["content"], "format": formatting})
    return result


def block_signature(
    block: types.Payload, *, image_name: str = ""
) -> types.Payload:
    """Discard transport IDs and defaults, retaining meaningful body content."""
    kind = block["type"]
    body = block[kind]
    if block.get("has_children") or body.get("children"):
        raise ValueError("notion_remote_body_conflict")
    result: types.Payload = {"type": kind}
    if kind == "divider":
        return result
    if kind == "image":
        if body.get("type") == "file_upload":
            if not image_name:
                raise ValueError("notion_remote_image_conflict")
            result["filename"] = image_name
        elif body.get("type") == "file":
            result["filename"] = parse.unquote(
                parse.urlsplit(body["file"]["url"]).path.rsplit("/", 1)[-1]
            )
        else:
            raise ValueError("notion_remote_image_conflict")
        result["caption"] = _rich_text(body.get("caption", []))
        return result
    if kind not in _BODY_KINDS:
        raise ValueError("notion_remote_body_conflict")
    result["text"] = _rich_text(body.get("rich_text", []))
    if body.get("color", "default") != "default":
        result["color"] = body["color"]
    if body.get("is_toggleable"):
        result["is_toggleable"] = True
    return result


def _image_name(version: types.Payload) -> str:
    return (
        "chart-"
        + hashlib.sha256(base64.b64decode(version["chart"])).hexdigest()
        + ".png"
    )


def version_blocks(version: types.Payload) -> list[types.Payload]:
    """Resolve chart placeholders from an immutable version's upload receipt."""
    blocks = json.loads(version["blocks"])
    if not isinstance(blocks, list):
        raise ValueError("notion_blocks_invalid")
    for i, block in enumerate(blocks):
        if not isinstance(block, dict):
            raise ValueError("notion_blocks_invalid")
        if block["type"] == "_newsletter_chart":
            if not version["upload_id"]:
                raise ValueError("notion_chart_not_uploaded")
            blocks[i] = {
                "object": "block",
                "type": "image",
                "image": {
                    "type": "file_upload",
                    "file_upload": {"id": version["upload_id"]},
                    "caption": block["_newsletter_chart"].get("caption", []),
                },
            }
    return blocks


def _chunk(blocks: list[types.Payload], offset: int) -> list[types.Payload]:
    batch: list[types.Payload] = []
    for block in blocks[offset : offset + 80]:
        proposed = [*batch, block]
        if (
            len(contracts.canonical_json({"children": proposed}).encode())
            > 400_000
        ):
            break
        batch = proposed
    if offset < len(blocks) and not batch:
        raise ValueError("notion_block_capacity")
    return batch


class NotionSync:
    """Project durable versions and reconcile uncertain external outcomes."""

    UNKNOWN_RETRY_AFTER_SECONDS = 86_400.0
    # One operations call reads back at most this many uncertain writes and
    # starts no new read after this many seconds; the next call continues
    # after the last write read, and comes round to the first again.
    OPS_BATCH = 16
    OPS_BUDGET_SECONDS = 120.0
    # A hard limit on one operations call from its arrival, the wait for the
    # consumer's step included: a read still running then is stopped, counted
    # unavailable, and the counts so far are answered. The deployment daemon
    # waits 180 s for the answer (platform deployment/ops_commands.py); keep
    # this below that, so its receipt carries these counts.
    OPS_DEADLINE_SECONDS = OPS_BUDGET_SECONDS + 30.0
    # The forced retry still leaves a younger write unknown: a timed-out write
    # can land at Notion after an absent read.
    OPS_RETRY_MIN_AGE_SECONDS = 1_800.0

    def __init__(
        self,
        journal: notion_journal.NotionJournal,
        api: notion_api.NotionWorkspace,
        *,
        include_personal: bool,
    ) -> None:
        self.journal, self.api = journal, api
        self.intake = notion_intake.NotionIntake(
            journal, include_personal=include_personal
        )
        # The consumer's step and the operations calls take turns.
        self.lock = asyncio.Lock()
        # Position of the uncertain write the last operations call read
        # (notion_journal.NotionJournal.unknown_writes). Memory only: after a
        # restart the cycle starts again from the first write.
        self.ops_after = (0, 0)

    async def _read_create(self, entity: types.Payload) -> bool:
        """Bind the one page the stable sync key finds; False when none."""
        pages = await self.api.lookup(entity["kind"], entity["key"])
        if len(pages) > 1:
            raise ValueError("notion_duplicate_sync_key")
        if not pages:
            return False
        page = pages[0]
        if page.get("in_trash", page.get("archived", False)):
            raise ValueError("notion_remote_page_trashed")
        self.journal.confirm_page(entity["key"], page["id"])
        return True

    async def _create(self, entity: types.Payload) -> None:
        key, kind = entity["key"], entity["kind"]
        if await self._read_create(entity):
            return
        if entity["create_state"] == "unknown":
            unknown_since = float(entity.get("unknown_since") or 0.0)
            if (
                unknown_since > 0
                and (self.journal.clock() - unknown_since)
                >= self.UNKNOWN_RETRY_AFTER_SECONDS
            ):
                self.journal.reset_unknown_create(key)
            else:
                # An absent read never proves a timed-out write didn't land.
                raise adapters.AdapterError(
                    "NOTION_CREATE_UNCONFIRMED", ambiguous=True
                )
        properties = self.journal.desired(entity)
        self.journal.begin_create(key)
        try:
            page_id = await self.api.create(kind, properties)
        except BaseException as exc:
            self.journal.fail_create(
                key,
                ambiguous=not isinstance(exc, adapters.AdapterError)
                or exc.ambiguous,
            )
            raise
        self.journal.confirm_page(
            key, page_id, contracts.content_hash(properties)
        )

    def _expected_prefix(
        self, entity: types.Payload, current: types.Payload
    ) -> list[types.Payload]:
        expected: list[types.Payload] = []
        for version in self.journal.versions(entity["key"]):
            if version["seq"] > current["seq"]:
                break
            blocks = version_blocks(version)
            count = (
                version["offset"]
                if version["seq"] == current["seq"]
                else len(blocks)
            )
            expected.extend(
                block_signature(block, image_name=_image_name(version))
                for block in blocks[:count]
            )
        return expected

    async def _reconcile_unknown(
        self, entity: types.Payload, version: types.Payload
    ) -> None:
        """Acknowledge an uncertain append by reading, never by repeating it."""
        if await self._read_append(entity, version):
            return
        unknown_since = float(version.get("unknown_since") or 0.0)
        if (
            unknown_since > 0
            and (self.journal.clock() - unknown_since)
            >= self.UNKNOWN_RETRY_AFTER_SECONDS
        ):
            self.journal.reset_unknown_append(version["seq"])
            return
        raise adapters.AdapterError("NOTION_APPEND_UNCONFIRMED", ambiguous=True)

    async def _read_append(
        self, entity: types.Payload, version: types.Payload
    ) -> bool:
        """Acknowledge a receipt the page shows; False when only the prefix."""
        blocks = version_blocks(version)
        prefix = self._expected_prefix(entity, version)
        # Old receipts contain signatures made before a readback normalization
        # fix. Rebuild from the immutable payload, preserving the original
        # receipt's block count (not today's chunk-size policy).
        receipt = json.loads(version["pending_chunk"])
        if not isinstance(receipt, list) or not receipt:
            raise ValueError("notion_invalid_append_receipt")
        offset = version["offset"] + len(receipt)
        if offset > len(blocks):
            raise ValueError("notion_invalid_append_receipt")
        pending = [
            block_signature(block, image_name=_image_name(version))
            for block in blocks[version["offset"] : offset]
        ]
        observed = await self._observed(entity)
        if observed == prefix + pending:
            self.journal.acknowledge_append(
                version["seq"], offset, complete=offset == len(blocks)
            )
            return True
        if observed == prefix:
            return False
        raise BodyConflictError(
            "state="
            + _label(version["state"])
            + " "
            + body_difference(observed, prefix, pending)
        )

    async def _observed(self, entity: types.Payload) -> list[types.Payload]:
        """Read the page's top-level blocks as signatures (or markers)."""
        return [
            observed_signature(block)
            for block in await self.api.children(entity["page_id"])
        ]

    async def _recover_conflict(self, entity: types.Payload) -> None:
        """Only read to see whether a previously conflicting body now matches.

        This covers a provider's harmless storage normalization after an
        upgrade, or a human undoing their edit. Genuine differences remain
        quarantined; duplicate identities and property conflicts aren't reset.
        """
        versions = [
            v
            for v in self.journal.versions(entity["key"])
            if v["state"] != "done"
        ]
        if not entity["page_id"] or not versions:
            raise UnresolvedConflictError
        version = versions[0]
        if version["state"] == "unknown":
            await self._reconcile_unknown(entity, version)
        elif version["state"] == "pending":
            prefix = self._expected_prefix(entity, version)
            chunk = [
                block_signature(block, image_name=_image_name(version))
                for block in _chunk(version_blocks(version), version["offset"])
            ]
            observed = await self._observed(entity)
            # A next chunk that landed without its acknowledgement is
            # acknowledged by the append path's own read, as after a restore.
            if observed != prefix and observed != prefix + chunk:
                raise BodyConflictError(
                    "state=pending " + body_difference(observed, prefix, chunk)
                )
        else:
            raise UnresolvedConflictError
        self.journal.resolve_conflict(entity["key"])

    async def _append(
        self, entity: types.Payload, version: types.Payload
    ) -> None:
        j = self.journal
        if version["state"] == "unknown":
            await self._reconcile_unknown(entity, version)
            return
        has_unattached_chart = any(
            block["type"] == "_newsletter_chart"
            for block in json.loads(version["blocks"])[version["offset"] :]
        )
        if (
            version["chart"]
            and version["state"] == "pending"
            and has_unattached_chart
            and (
                not version["upload_id"]
                or time.time() - version["upload_at"] > 3300
            )
        ):
            # A lost upload alone creates no visible page/content; replacing an
            # unattached expiring upload is safe and is not a repeated append.
            upload_id = await self.api.upload_png(
                base64.b64decode(version["chart"], validate=True)
            )
            j.record_upload(version["seq"], upload_id, time.time())
            return
        blocks = version_blocks(version)
        prefix = self._expected_prefix(entity, version)
        chunk = _chunk(blocks, version["offset"])
        expected_chunk = [
            block_signature(block, image_name=_image_name(version))
            for block in chunk
        ]
        if not chunk:
            j.finish_version(version["seq"])
            return
        # Check the existing managed page before each mutation, including after
        # journal restoration. Human edits are never silently deleted/replaced.
        observed = await self._observed(entity)
        if observed == prefix + expected_chunk:
            # Recover acknowledgement loss across a restored local checkpoint.
            offset = version["offset"] + len(chunk)
            j.acknowledge_append(
                version["seq"], offset, complete=offset == len(blocks)
            )
            return
        if observed != prefix:
            raise BodyConflictError(
                "state=pending "
                + body_difference(observed, prefix, expected_chunk)
            )
        j.begin_append(version["seq"], expected_chunk)
        try:
            response = await self.api.append(entity["page_id"], chunk)
            acknowledged = [
                block_signature(block, image_name=_image_name(version))
                for block in response
            ]
            if acknowledged != expected_chunk:
                raise adapters.AdapterError(
                    "NOTION_APPEND_UNCONFIRMED", ambiguous=True
                )
        except BaseException as exc:
            j.fail_append(
                version["seq"],
                ambiguous=not isinstance(exc, adapters.AdapterError)
                or exc.ambiguous,
            )
            raise
        offset = version["offset"] + len(chunk)
        j.acknowledge_append(
            version["seq"], offset, complete=offset == len(blocks)
        )

    async def settle_unknown(self, *, retry_absent: bool) -> types.Payload:
        """Read back uncertain writes now, for the operations channel.

        Each create or append whose outcome is unknown is read back by its
        stable sync key, as the consumer does: a write the read shows landed is
        acknowledged. With ``retry_absent`` (the owner's forced retry) a write
        the read shows absent, unknown for at least OPS_RETRY_MIN_AGE_SECONDS,
        goes back to the consumer at once instead of after
        UNKNOWN_RETRY_AFTER_SECONDS; without it nothing is reset. Only the
        consumer writes to Notion, after reading the page again. Conflicts and
        quarantined entities stay as they are. Delivery, packets and workflow
        attempts are never read or changed. Answers counts only, at the latest
        OPS_DEADLINE_SECONDS after the call.
        """
        counts = dict.fromkeys(
            (
                "checked",
                "confirmed",
                "absent",
                "retried",
                "conflict",
                "unavailable",
            ),
            0,
        )
        loop = asyncio.get_running_loop()
        started = loop.time()
        deadline = started + self.OPS_DEADLINE_SECONDS
        try:
            # Waiting for the consumer's step counts against the deadline.
            async with asyncio.timeout_at(deadline):
                await self.lock.acquire()
        except TimeoutError:
            counts["unavailable"] += 1
        else:
            j = self.journal
            try:
                with j.store.deployment.activity("notion_ops"):
                    for entity, version, position in j.unknown_writes(
                        self.OPS_BATCH, self.ops_after
                    ):
                        if loop.time() - started >= self.OPS_BUDGET_SECONDS:
                            break
                        counts["checked"] += 1
                        # The next call starts after this write, whatever it
                        # shows.
                        self.ops_after = position
                        outcome = await self._settle(
                            entity,
                            version,
                            retry_absent=retry_absent,
                            deadline=deadline,
                        )
                        for name in outcome:
                            counts[name] += 1
                        if "unavailable" in outcome:
                            break
            finally:
                self.lock.release()
        return {
            "version": 1,
            **counts,
            "remaining": self.journal.unknown_count(),
        }

    async def _settle(
        self,
        entity: types.Payload,
        version: types.Payload | None,
        *,
        retry_absent: bool,
        deadline: float,
    ) -> tuple[str, ...]:
        """Read one uncertain write back; answer the counters it adds."""
        j = self.journal
        try:
            # Stopping at the deadline is safe: the read is the only await,
            # and journal writes happen after it returns.
            async with asyncio.timeout_at(deadline):
                if version is None:
                    landed = await self._read_create(entity)
                else:
                    landed = await self._read_append(entity, version)
        except asyncio.CancelledError:
            raise
        except (adapters.AdapterError, TimeoutError):
            return ("unavailable",)
        except (ValueError, KeyError, TypeError):
            return ("conflict",)
        if landed:
            j.clear_error(entity["key"])
            return ("confirmed",)
        receipt = entity if version is None else version
        unknown_since = float(receipt.get("unknown_since") or 0.0)
        if not (
            retry_absent
            and unknown_since > 0
            and (j.clock() - unknown_since) >= self.OPS_RETRY_MIN_AGE_SECONDS
        ):
            return ("absent",)
        if version is None:
            j.reset_unknown_create(entity["key"])
        else:
            j.reset_unknown_append(version["seq"])
        j.make_due(entity["key"])
        return ("absent", "retried")

    async def step(self) -> bool:
        """Advance at most one due entity without repeating uncertain writes."""
        async with self.lock:
            return await self._step()

    async def _step(self) -> bool:
        with self.journal.store.deployment.activity(
            "notion", required=False
        ) as admitted:
            if not admitted:
                return False
            j = self.journal
            for entity in j.due_entities(time.time()):
                key = entity["key"]
                try:
                    if entity["create_state"] == "conflict":
                        await self._recover_conflict(entity)
                    elif not entity["page_id"]:
                        await self._create(entity)
                    else:
                        versions = [
                            v for v in j.versions(key) if v["state"] != "done"
                        ]
                        if versions:
                            await self._append(entity, versions[0])
                        else:
                            desired = j.desired(entity)
                            if (
                                contracts.content_hash(desired)
                                == entity["applied_hash"]
                            ):
                                continue
                            # Assignment PATCH may reapply the same managed
                            # property values after an unknown response.
                            await self.api.patch(
                                entity["kind"], entity["page_id"], desired
                            )
                            j.acknowledge_properties(
                                key, contracts.content_hash(desired)
                            )
                    j.clear_error(key)
                except asyncio.CancelledError:
                    raise
                except adapters.AdapterError as exc:
                    j.retry(key, exc.code)
                    logger.warning("Notion projection deferred: %s", exc.code)
                except (ValueError, KeyError, TypeError) as exc:
                    j.quarantine(
                        key,
                        conflict_detail(exc),
                        keep=isinstance(exc, UnresolvedConflictError),
                    )
                    j.retry(key, "NOTION_PROJECTION_CONFLICT")
                    diagnostics.record_failure(
                        logger,
                        phase="notion_projection",
                        error=exc,
                        reference=key,
                    )
                return True
            return False

    async def run(self) -> None:
        """Scan frozen artifacts and project them until cancelled."""
        next_scan = 0.0
        while True:
            phase = "notion_intake"
            try:
                if time.monotonic() >= next_scan:
                    with self.journal.store.deployment.activity(
                        "notion_intake", required=False
                    ) as admitted:
                        imported = self.intake.scan() if admitted else 0
                    next_scan = time.monotonic() + (1 if imported else 60)
                phase = "notion_projection"
                worked = await self.step()
            except asyncio.CancelledError:
                raise
            # Isolate the optional mirror; keep source data out of diagnostics.
            except Exception as exc:  # noqa: BLE001
                # Do not expose source bodies, private events, paths or tokens.
                diagnostics.record_failure(logger, phase=phase, error=exc)
                worked = False
            await asyncio.sleep(0.6 if worked else 5)
