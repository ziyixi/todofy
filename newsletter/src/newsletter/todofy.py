"""Fetch the owner's private digest, never public research packets.

Recommendation mode, the normal one, builds the reminders of the day from two
reads through Todofy's hooks host: /api/recommendation, what Todofy's own model
found in the mail of the last 24 hours (NOT a free database read), and
/api/newsletter/context, the owner's dated tasks. reminders.py then chooses by
date. Each is read once, never retried, and either may be missing: the digest
says so. Summary mode shows /api/summary as one text.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
import datetime
import json
import logging
import math
import re
from typing import Protocol
import urllib.parse as parse
import zoneinfo

import httpx
import ziyixi_tracing

import newsletter.contracts as contracts
import newsletter.reminders as reminders
import newsletter.types as types

_LOGGER = logging.getLogger(__name__)
_MAX_RESPONSE_BYTES = 128 * 1024
_MAX_SUMMARY_CHARS = 12_000
_CANDIDATES = 10
_CONTEXT_SECONDS = 8
# The digest carries this beside its public fields: the keys of the reminders
# it shows, which the worker stores apart (the digest message has no field).
REMINDER_KEYS = "reminder_keys"
_LIMITATIONS = (
    "来自 Todofy 最近 24 小时入库事件的上游模型概述；"
    "不是 Todoist 的当前任务清单，"
    "也不代表事项已经完成。上游未提供逐条事件时间或原文核验链接。"
)
_REMINDER_LIMITATIONS = (
    "按日期从最近的邮件和任务清单里选出；没列出的不代表已经办完。"
)
_MESSAGES = {
    "todofy_disabled": "尚未启用 Todofy；此处保留你的事件概述位置。",
    "todofy_unavailable": "暂时无法读取 Todofy，本期不能据此判断是否有新事件。",
    "todofy_auth_failed": "Todofy 认证未通过，本期没有取得事件概述。",
    "todofy_timeout": "Todofy 响应超时，本期没有取得事件概述。",
    "todofy_invalid_response": (
        "Todofy 返回了无法安全使用的数据，本期没有取得事件概述。"
    ),
    "todofy_historical_unavailable": (
        "Todofy 当前接口只提供抓取时刻之前的 24 小时概述，不能用于历史日期。"
    ),
}


class TodofyAdapter(Protocol):
    """Read a private digest without supplying public editorial evidence."""

    async def fetch(self, issue_date: str) -> types.Payload:
        """Fetch a digest or return an explicit unavailable state."""
        ...


def _date(value: str) -> datetime.date:
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}", value
    ):
        raise ValueError("Invalid Todofy issue date")
    try:
        return datetime.date.fromisoformat(value)
    except ValueError:
        raise ValueError("Invalid Todofy issue date") from None


def _base(
    state: types.DigestState, fetched_at: str = "", *, fixture: bool = False
) -> types.Payload:
    return {
        "state": state,
        "title": "你的事件概述",
        "summary": "",
        "items": [],
        "time_window_hours": 24,
        "fetched_at": fetched_at,
        "source_label": "Todofy · 最近入库事件",
        "limitations": _LIMITATIONS,
        "is_fixture": fixture,
        "error_code": "",
    }


def printed(digest: types.Payload) -> types.Payload:
    """The digest as the edition prints and stores it, without the keys."""
    return {k: v for k, v in digest.items() if k != REMINDER_KEYS}


def unavailable_digest(
    code: str = "todofy_unavailable", fetched_at: str = ""
) -> types.Payload:
    """Build safe failure data without raw exceptions or response bodies."""
    if code not in _MESSAGES:
        code = "todofy_unavailable"
    result = _base(
        "disabled" if code == "todofy_disabled" else "unavailable", fetched_at
    )
    result.update(error_code=code, summary=_MESSAGES[code])
    return result


class DisabledTodofy:
    """Represent an explicitly disabled private-digest integration."""

    async def fetch(self, issue_date: str) -> types.Payload:
        """Return date-validated data without contacting Todofy."""
        _date(issue_date)
        return unavailable_digest("todofy_disabled")


class FakeTodofy:
    """Supply fictional, offline reminders deterministic for an issue date."""

    async def fetch(self, issue_date: str) -> types.Payload:
        """Return date-validated data without contacting Todofy."""
        today = _date(issue_date)
        chosen = reminders.select(
            [
                reminders.Reminder(
                    keys=("todo.tasks.demo-1",),
                    kind="todo",
                    title="回复研究讨论的时间",
                    label="回复讨论时间",
                    detail="演示任务，当天截止",
                    day=today,
                    owned=True,
                ),
                reminders.Reminder(
                    keys=("event.todofy.demo-2",),
                    kind="event",
                    title="示例餐厅午餐",
                    label="示例餐厅午餐",
                    detail="演示预订，两人",
                    day=today,
                    time="12:30",
                ),
                reminders.Reminder(
                    keys=("account.todofy.demo-3",),
                    kind="account",
                    title="示例平台新建了访问令牌",
                    label="示例平台 新令牌",
                    detail="演示通知",
                ),
                reminders.Reminder(
                    keys=("event.todofy.demo-4",),
                    kind="event",
                    title="示例书店取书",
                    label="示例书店取书",
                    detail="演示预约",
                    day=today + datetime.timedelta(days=3),
                    time="15:00",
                ),
            ],
            (),
            today,
            5,
        )
        result = _base("current", f"{issue_date}T12:00:00+00:00", fixture=True)
        result.update(
            title="今天",
            items=chosen.items,
            source_label="演示数据",
            limitations=(
                "演示数据，用于检查个人栏目样式；"
                "未连接 Todofy、任务或任何模型。"
            ),
        )
        result[REMINDER_KEYS] = chosen.keys
        return result


def validate_todofy_configuration(
    base_url: str, username: str, password: str
) -> str:
    """Validate an operator-owned HTTPS origin and Basic Auth credentials."""
    try:
        parsed = parse.urlsplit(base_url)
        port = parsed.port
        if (
            not isinstance(base_url, str)
            or len(base_url) > 2048
            or any(char.isspace() or ord(char) < 32 for char in base_url)
            or parsed.scheme != "https"
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
            or parsed.path not in {"", "/"}
            or port not in {None, 443}
            or "\\" in base_url
            or any(char in parsed.netloc for char in "%@")
        ):
            raise ValueError
        # This is operator configuration, not an SSRF-prone content URL. HTTPS
        # Private hosts are allowed; proxy environment settings and redirects
        # remain disabled so credentials cannot be forwarded to another origin.
        parsed.hostname.encode("idna")
        for secret in (username, password):
            if (
                not isinstance(secret, str)
                or not secret
                or len(secret) > 1024
                or any(ord(char) < 32 or ord(char) == 127 for char in secret)
            ):
                raise ValueError
        if ":" in username:
            raise ValueError
    except (ValueError, TypeError, AttributeError, UnicodeError):
        raise ValueError("Invalid Todofy HTTPS origin or credentials") from None
    return base_url.rstrip("/")


def _unique_object(pairs: list[tuple[str, object]]) -> types.Payload:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError
        result[key] = value
    return result


def _invalid_constant(_: str) -> None:
    raise ValueError


def _object(data: bytes) -> types.Payload:
    body = json.loads(
        data, object_pairs_hook=_unique_object, parse_constant=_invalid_constant
    )
    if not isinstance(body, dict):
        raise ValueError
    return body


def _decode_summary(data: bytes, fetched_at: str) -> types.Payload:
    body = _object(data)
    count, window, summary = (
        body.get("task_count"),
        body.get("time_window_hours"),
        body.get("summary"),
    )
    if (
        type(count) is not int
        or not 0 <= count <= 1_000_000
        or type(window) is not int
        or window != 24
        or not isinstance(summary, str)
        or len(summary) > _MAX_SUMMARY_CHARS
        or any(
            (ord(char) < 32 and char not in "\n\t\r") or ord(char) == 127
            for char in summary
        )
        or (count > 0 and not summary.strip())
    ):
        raise ValueError
    result = _base("current" if count else "empty", fetched_at)
    result.update(
        task_count=count,
        # Do not show upstream's obsolete "check your service" error-like text
        # when task_count explicitly proves a successful empty result.
        summary=summary.strip()
        if count
        else "最近 24 小时没有新的入库事件；这不代表没有未完成任务。",
        source_label="Todofy · 近 24 小时事件综合概述",
    )
    return result


def _tasks(body: types.Payload) -> list[types.Payload]:
    """The recommendation's items by rank; raise ValueError on a bad answer."""
    tasks, count = body.get("tasks"), body.get("task_count")
    if not isinstance(tasks, list) or len(tasks) > _CANDIDATES:
        raise ValueError
    if "task_count" in body and (
        type(count) is not int or not 0 <= count <= 1_000_000
    ):
        raise ValueError
    if count == 0 and tasks:
        raise ValueError
    ranked: dict[int, types.Payload] = {}
    for index, task in enumerate(tasks, 1):
        if not isinstance(task, dict):
            raise ValueError
        rank = task.get("rank", 0)
        if type(rank) is not int or rank < 0 or rank > 100:
            raise ValueError
        if (rank or index) in ranked:
            raise ValueError
        for text, limit in (
            (task.get("title"), 500),
            (task.get("reason"), 4000),
        ):
            if (
                not isinstance(text, str)
                or not text.strip()
                or len(text) > limit
                or any(
                    (ord(c) < 32 and c not in "\n\r\t") or ord(c) == 127
                    for c in text
                )
            ):
                raise ValueError
        ranked[rank or index] = task
    return [ranked[rank] for rank in sorted(ranked)]


def _reminder_digest(
    report: types.Payload | None,
    context: reminders.Context | None,
    today: datetime.date,
    fetched_at: str,
    top: int,
) -> types.Payload:
    """The day's reminders from whatever could be read."""
    mail = reminders.from_report(_tasks(report)) if report else []
    chosen = reminders.select(
        [*(context.tasks if context else ()), *mail],
        context.mutes if context else (),
        today,
        top,
        context.missing if context else (),
    )
    notes = []
    if report is None:
        notes.append("今天没读到邮件里的事项。")
    if context is None or "today" in context.unavailable:
        notes.append("今天没读到任务清单。")
    if context is not None and "agreements" in context.unavailable:
        notes.append("没读到不再提醒的约定，已静音的事项也可能列出。")
    if chosen.omitted:
        notes.append(f"另有 {chosen.omitted} 条没列出，见任务和邮件。")
    if not chosen.items and not notes:
        notes.append("没有要提醒的事。")
    result = _base("current" if chosen.items else "empty", fetched_at)
    result.update(
        title="今天",
        summary="".join(notes),
        items=chosen.items,
        source_label="邮件与任务清单",
        limitations=_REMINDER_LIMITATIONS,
    )
    result[REMINDER_KEYS] = chosen.keys
    return result


class _UnreadableError(Exception):
    """A read that failed for a reason with a finite public code."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


async def _content(response: httpx.Response) -> bytes:
    """A bounded JSON answer; raise _UnreadableError for any other."""
    if response.status_code in {401, 403}:
        raise _UnreadableError("todofy_auth_failed")
    if response.status_code != 200:
        raise _UnreadableError("todofy_unavailable")
    kind = response.headers.get("content-type", "")
    if kind.split(";", 1)[0].strip() != "application/json":
        raise _UnreadableError("todofy_invalid_response")
    content = bytearray()
    async for chunk in response.aiter_bytes():
        if len(content) + len(chunk) > _MAX_RESPONSE_BYTES:
            raise _UnreadableError("todofy_invalid_response")
        content.extend(chunk)
    return bytes(content)


class Todofy:
    """Read a private HTTPS digest once, without automatic retries."""

    def __init__(
        self,
        base_url: str,
        username: str,
        password: str,
        *,
        mode: str = "recommendation",
        top: int = 5,
        time_zone: str = "America/Los_Angeles",
        timeout: float = 45,
        transport: httpx.AsyncBaseTransport | None = None,
        clock: Callable[[], datetime.datetime] | None = None,
    ):
        origin = validate_todofy_configuration(base_url, username, password)
        if (
            mode not in {"recommendation", "summary"}
            or type(top) is not int
            or not 1 <= top <= 10
        ):
            raise ValueError("Invalid Todofy endpoint mode or top count")
        if (
            not isinstance(timeout, (int, float))
            or not math.isfinite(timeout)
            or not 0 < timeout <= 60
        ):
            raise ValueError("Invalid Todofy timeout")
        self._origin = origin
        self._mode, self._top = mode, top
        self._auth = httpx.BasicAuth(username, password)
        self._zone = zoneinfo.ZoneInfo(time_zone)
        self._timeout = timeout
        self._transport = transport
        self._clock = clock or (lambda: datetime.datetime.now(datetime.UTC))

    async def fetch(self, issue_date: str) -> types.Payload:
        """Fetch today's bounded digest or return a finite unavailable state."""
        requested = _date(issue_date)
        instant = self._clock()
        if instant.tzinfo is None:
            raise ValueError("Todofy clock must have a timezone")
        fetched_at = instant.astimezone(datetime.UTC).isoformat()
        if requested != instant.astimezone(self._zone).date():
            return unavailable_digest(
                "todofy_historical_unavailable", fetched_at
            )
        async with httpx.AsyncClient(
            auth=self._auth,
            transport=self._transport,
            timeout=self._timeout,
            follow_redirects=False,
            trust_env=False,
            headers={"Accept": "application/json"},
        ) as client:
            try:
                result = (
                    await self._reminders(client, requested, fetched_at)
                    if self._mode == "recommendation"
                    else _decode_summary(
                        await self._read(client, "/api/summary", self._timeout),
                        fetched_at,
                    )
                )
                contracts.validate_personal_digest(printed(result))
            except _UnreadableError as exc:
                return unavailable_digest(exc.code, fetched_at)
            except (ValueError, UnicodeError, RecursionError):
                return unavailable_digest("todofy_invalid_response", fetched_at)
            return result

    async def _read(
        self, client: httpx.AsyncClient, path: str, seconds: float
    ) -> bytes:
        """One bounded GET; raise _UnreadableError instead of any detail."""
        try:
            with ziyixi_tracing.call("todofy") as attempt:
                async with (
                    asyncio.timeout(seconds),
                    client.stream(
                        "GET", self._origin + path, headers=attempt.headers
                    ) as response,
                ):
                    attempt.answered(response.status_code)
                    return await _content(response)
        except (httpx.TimeoutException, TimeoutError):
            raise _UnreadableError("todofy_timeout") from None
        except httpx.HTTPError:
            raise _UnreadableError("todofy_unavailable") from None

    async def _context(
        self, client: httpx.AsyncClient, today: datetime.date
    ) -> reminders.Context | None:
        """The dated tasks, or None: an older Todofy has no such route."""
        try:
            data = await self._read(
                client,
                "/api/newsletter/context",
                min(self._timeout, _CONTEXT_SECONDS),
            )
            context = reminders.from_context(_object(data), today)
            if context.unavailable:
                _LOGGER.warning("reminder_context_unavailable")
            return context
        except (_UnreadableError, ValueError, UnicodeError, RecursionError):
            _LOGGER.warning("reminder_context_unavailable")
            return None

    async def _report(self, client: httpx.AsyncClient) -> types.Payload:
        body = _object(
            await self._read(
                client,
                f"/api/recommendation?top={_CANDIDATES}",
                self._timeout,
            )
        )
        _tasks(body)
        return body

    async def _reminders(
        self, client: httpx.AsyncClient, today: datetime.date, fetched_at: str
    ) -> types.Payload:
        read, context = await asyncio.gather(
            self._report(client),
            self._context(client, today),
            return_exceptions=True,
        )
        if isinstance(context, BaseException):
            raise context
        report: types.Payload | None = None
        if not isinstance(read, BaseException):
            report = read
        elif (
            context is None
            or ("today" in context.unavailable and not context.missing)
            or not isinstance(
                read,
                (_UnreadableError, ValueError, UnicodeError, RecursionError),
            )
        ):
            raise read
        else:
            _LOGGER.warning("reminder_report_unavailable")
        return _reminder_digest(report, context, today, fetched_at, self._top)
