"""The owner's assistant notes through Todofy: feedback in, headlines out.

The owner's assistant keeps two things for this service in Personal MCP,
which Todofy's hooks host relays with the private digest's Basic credential
(``TODO_API_*``):

- ``GET /api/newsletter/feedback``: the owner's active feedback on topic
  choices. A run freezes it into its inputs before selection, which weighs it
  only as a reader preference, never above safety, sourcing or the budget.
- ``PUT /api/newsletter/editions/{issue_date}``: after a delivery the provider
  accepted, the edition's title and each section's heading with its first
  sentence, so the assistant can read today's topics aloud, and the keys of
  the reminders it showed (reminders.py), so it does not say them again.

Both are best effort: a failure is logged as a finite code and never fails a
run or a send. Nothing is retried; the next run reads the feedback again and
the next delivery shares its own edition.
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
import datetime
import json
import logging
import re
from typing import Any, Protocol

import httpx
import ziyixi_tracing

import newsletter.todofy as newsletter_todofy
import newsletter.types as types

_LOGGER = logging.getLogger(__name__)
_MAX_FEEDBACK_BYTES = 64 * 1024
FEEDBACK_KINDS = frozenset({"more", "less", "wrong", "note"})
MAX_FEEDBACK = 30
MAX_ITEMS = 12
_LINE_CHARS = 160
_SENTENCE = re.compile(r"^(.+?[。！？!?]|.+?\.(?=\s|$))", re.DOTALL)


class ReaderNotes(Protocol):
    """Feedback for selection; a delivered edition's headlines out."""

    async def feedback(self) -> list[types.Payload]:
        """Return the active feedback, or [] when it cannot be read."""
        ...

    async def share(
        self, edition: types.EditionRecord, reminders: list[str]
    ) -> None:
        """Share a delivered edition's headlines and keys; never raise."""
        ...


class DisabledReaderNotes:
    """No assistant notes: no feedback, nothing shared."""

    async def feedback(self) -> list[types.Payload]:
        """Return no feedback."""
        return []

    async def share(
        self, edition: types.EditionRecord, reminders: list[str]
    ) -> None:
        """Share nothing."""
        return


def _text(value: object, limit: int) -> str | None:
    if not isinstance(value, str):
        return None
    text = " ".join(value.split())
    return text[:limit] if text else None


def valid_feedback(value: object) -> list[types.Payload]:
    """The well-formed, bounded feedback a run may freeze, at most 30."""
    entries = value.get("feedback") if isinstance(value, Mapping) else None
    if not isinstance(entries, list):
        raise ValueError("Invalid feedback answer")
    result: list[types.Payload] = []
    for entry in entries:
        if (
            not isinstance(entry, Mapping)
            or entry.get("kind") not in FEEDBACK_KINDS
        ):
            continue
        text = _text(entry.get("text"), 300)
        if text is None:
            continue
        item: types.Payload = {"kind": entry["kind"], "text": text}
        if (heading := _text(entry.get("heading"), 300)) is not None:
            item["heading"] = heading
        issue_date = entry.get("issue_date")
        if isinstance(issue_date, str) and re.fullmatch(
            r"\d{4}-\d{2}-\d{2}", issue_date
        ):
            item["issue_date"] = issue_date
        result.append(item)
        if len(result) == MAX_FEEDBACK:
            break
    return result


def _first_sentence(paragraphs: object) -> str:
    if not isinstance(paragraphs, list) or not paragraphs:
        return ""
    first = paragraphs[0]
    text = (
        _text(first.get("text") if isinstance(first, Mapping) else None, 4000)
        or ""
    )
    match = _SENTENCE.match(text)
    sentence = match.group(1) if match else text
    return (
        sentence
        if len(sentence) <= _LINE_CHARS
        else sentence[: _LINE_CHARS - 1] + "…"
    )


def headlines(edition: Mapping[str, Any], sent_at: str) -> types.Payload | None:
    """Title and each heading with its first sentence; None without a draft."""
    draft = edition.get("draft")
    if not isinstance(draft, Mapping):
        return None
    title = _text(draft.get("title"), 300)
    sections = draft.get("sections")
    if title is None or not isinstance(sections, list):
        return None
    items = []
    for section in sections[:MAX_ITEMS]:
        if (
            not isinstance(section, Mapping)
            or (heading := _text(section.get("heading"), 300)) is None
        ):
            continue
        items.append(
            {
                "heading": heading,
                "line": _first_sentence(section.get("paragraphs")),
            }
        )
    if not items:
        return None
    return {"title": title, "items": items, "sent_at": sent_at}


class TodofyReaderNotes:
    """Feedback and headlines through Todofy's hooks host, never retried."""

    def __init__(
        self,
        base_url: str,
        username: str,
        password: str,
        *,
        timeout: float = 5,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self._origin = newsletter_todofy.validate_todofy_configuration(
            base_url, username, password
        )
        self._auth = httpx.BasicAuth(username, password)
        self._timeout = timeout
        self._transport = transport

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            auth=self._auth,
            transport=self._transport,
            timeout=self._timeout,
            follow_redirects=False,
            trust_env=False,
            headers={"Accept": "application/json"},
        )

    async def feedback(self) -> list[types.Payload]:
        """Return the active feedback, or an empty list with a logged code."""
        try:
            with ziyixi_tracing.call("todofy") as attempt:
                async with (
                    asyncio.timeout(self._timeout),
                    self._client() as client,
                    client.stream(
                        "GET",
                        self._origin + "/api/newsletter/feedback",
                        headers=attempt.headers,
                    ) as response,
                ):
                    attempt.answered(response.status_code)
                    if response.status_code != 200:
                        _LOGGER.warning(
                            "reader_feedback_unavailable status=%s",
                            response.status_code,
                        )
                        return []
                    content = bytearray()
                    async for chunk in response.aiter_bytes():
                        if len(content) + len(chunk) > _MAX_FEEDBACK_BYTES:
                            _LOGGER.warning("reader_feedback_too_large")
                            return []
                        content.extend(chunk)
            return valid_feedback(json.loads(bytes(content)))
        except (httpx.HTTPError, TimeoutError):
            _LOGGER.warning("reader_feedback_unavailable")
            return []
        except (ValueError, UnicodeError, RecursionError):
            _LOGGER.warning("reader_feedback_invalid")
            return []

    async def share(
        self, edition: types.EditionRecord, reminders: list[str]
    ) -> None:
        """Share an accepted edition's headlines; log a code on failure."""
        sent_at = (
            datetime.datetime.now(datetime.UTC)
            .isoformat(timespec="seconds")
            .replace("+00:00", "Z")
        )
        payload = headlines(edition, sent_at)
        if payload is None:
            return
        if reminders:
            payload["reminders"] = reminders
        try:
            with ziyixi_tracing.call("todofy") as attempt:
                async with (
                    asyncio.timeout(self._timeout),
                    self._client() as client,
                ):
                    response = await client.put(
                        self._origin
                        + "/api/newsletter/editions/"
                        + edition["issue_date"],
                        json=payload,
                        headers=attempt.headers,
                    )
                attempt.answered(response.status_code)
            if response.status_code != 200:
                _LOGGER.warning(
                    "reader_headlines_refused status=%s edition=%s",
                    response.status_code,
                    edition["id"],
                )
        except (httpx.HTTPError, TimeoutError):
            _LOGGER.warning(
                "reader_headlines_unavailable edition=%s", edition["id"]
            )


def configured(settings: Any) -> ReaderNotes:
    """Todofy's relay when the private digest uses Todofy, otherwise none."""
    if getattr(settings, "todofy_backend", "disabled") != "todofy":
        return DisabledReaderNotes()
    return TodofyReaderNotes(
        settings.todofy_base_url, settings.todofy_user, settings.todofy_password
    )
