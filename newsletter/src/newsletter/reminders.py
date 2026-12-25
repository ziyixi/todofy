"""What today's edition reminds the owner of, chosen by date with plain rules.

Two private sources: the items Todofy read out of the owner's mail, and the
assistant's context, read through Todofy's hooks host: the open tasks that have
a time or a real deadline, or that the owner put on today, and what the owner is
missing now while Claude is away and cannot tell them. Code alone picks, orders
and words the block; no model sees these titles, and nothing here is logged.

The rules, in the order they decide:

- What the owner is missing now comes first, always and all of it.
- An appointment shows on its own day, never before in the block above.
- A deadline shows the day before and on the day; once it has passed, only if
  its mail arrived in the last 24 hours.
- A task the owner only put on a day shows that day, at most three of them:
  the whole list is in Tasks.
- Something to do without a date shows on the day its mail arrives and the day
  after. A week-old bill is most likely paid already.
- Account notices show on the day they arrive, all of them on one line.
- Everything else dated in the coming week goes into its own short list, but a
  bill or form only while its mail is new: it comes back the day before.
- When the coming week has nothing, that list looks one week further, for the
  owner's own deadlines and for appointments.
- What the owner has settled is left out by the key prefixes they muted.

A report from before Todofy named what an item is falls back to the wording
rules in personal.py, with the age its explanation starts with.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import dataclasses
import datetime
import re
from typing import Any, Literal

import newsletter.personal as personal
import newsletter.types as types

Kind = Literal["todo", "account", "event"]

# The block stays readable at a glance, also on a day with a lot of mail.
MAX_MISSING = 5
MAX_ACCOUNTS = 6
MAX_PLANNED = 3
MAX_COMING = 5
COMING_DAYS = 7
MAX_FAR = 2
FAR_DAYS = 14
MAX_KEYS = 60
_DETAIL_CHARS = 120
_LABEL_CHARS = 24
_KINDS: dict[str, Kind] = {
    "todo": "todo",
    "account": "account",
    "event": "event",
}
_WEEKDAYS = "一二三四五六日"

_AGE = re.compile(r"^\s*[（(]\s*(\d{1,3})\s*天前\s*[）)]\s*")
_DAY = re.compile(r"\d{4}-\d{2}-\d{2}")
_TIME = re.compile(r"([01]\d|2[0-3]):[0-5]\d")
_KEY = re.compile(r"[a-z]+\.[a-z]+\.[A-Za-z0-9_-]{1,128}")
_EVENT_ID = re.compile(r"[A-Za-z0-9_-]{1,100}")
_SENTENCE = re.compile(r"[^。！？!?]+[。！？!?]?")
_MISSING_LABEL = "现在就少"
_IGNORED = re.compile(r"[\W_]+")


@dataclasses.dataclass(frozen=True)
class Reminder:
    """One checked private item, whatever it was read from."""

    keys: tuple[str, ...]
    kind: Kind
    title: str
    label: str
    detail: str
    day: datetime.date | None = None
    time: str = ""
    age_days: int = 0
    # The owner's own task, as opposed to something read out of a mail.
    owned: bool = False
    # A task that is only planned for its day, not due by it.
    planned: bool = False


@dataclasses.dataclass(frozen=True)
class Missing:
    """Something the owner is missing now, and since when on their clock."""

    text: str
    day: datetime.date
    time: str = ""


@dataclasses.dataclass(frozen=True)
class Context:
    """The assistant's part: dated tasks, and the key prefixes to leave out."""

    tasks: tuple[Reminder, ...] = ()
    mutes: tuple[str, ...] = ()
    missing: tuple[Missing, ...] = ()
    unavailable: frozenset[str] = frozenset()


@dataclasses.dataclass(frozen=True)
class Selection:
    """What an edition prints and the keys it hands over after delivery."""

    items: list[types.PersonalItem]
    keys: list[str]
    omitted: int


def _day(value: object) -> datetime.date | None:
    if not isinstance(value, str) or not _DAY.fullmatch(value):
        return None
    try:
        return datetime.date.fromisoformat(value)
    except ValueError:
        return None


def _time(value: object) -> str:
    return value if isinstance(value, str) and _TIME.fullmatch(value) else ""


def _line(value: object, limit: int) -> str:
    """One bounded line; the row's own separators are not the text's to use."""
    if not isinstance(value, str):
        return ""
    text = " ".join(
        "".join(c if c.isprintable() else " " for c in value).split()
    ).replace("｜", "|")
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _brief(text: str) -> str:
    """Keep whole sentences up to the limit, and always the first."""
    result = ""
    for sentence in _SENTENCE.findall(text):
        if result and len(result) + len(sentence) > _DETAIL_CHARS:
            break
        result += sentence
    return _line(result, _DETAIL_CHARS)


def from_report(tasks: Sequence[Mapping[str, Any]]) -> list[Reminder]:
    """Read the items of a validated Todofy recommendation, in its order."""
    result = []
    for task in tasks:
        title = _line(task["title"], 200)
        reason = str(task["reason"])
        spoken = _AGE.match(reason)
        detail = _brief(_AGE.sub("", reason))
        age = task.get("age_days")
        if type(age) is not int or age < 0:
            age = int(spoken.group(1)) if spoken else 0
        kind = _KINDS.get(str(task.get("kind")))
        if kind is None:
            if personal.is_routine(f"{title}\n{reason}"):
                continue
            kind = "todo"
        mails = task.get("event_ids")
        day = _day(task.get("day"))
        result.append(
            Reminder(
                keys=tuple(
                    f"{kind}.todofy.{mail}"
                    for mail in (mails if isinstance(mails, list) else [])
                    if isinstance(mail, str) and _EVENT_ID.fullmatch(mail)
                ),
                kind=kind,
                title=title,
                label=_line(task.get("label"), _LABEL_CHARS)
                or _line(title, _LABEL_CHARS),
                detail=detail,
                day=day,
                time=_time(task.get("start_time")) if day else "",
                age_days=age,
            )
        )
    return result


def _missing(value: object) -> tuple[Missing, ...]:
    """What the owner is missing; an older assistant's answer has no list."""
    found = []
    for entry in value if isinstance(value, list) else []:
        if not isinstance(entry, Mapping):
            continue
        text, day = _line(entry.get("text"), 200), _day(entry.get("day"))
        if text and day is not None:
            found.append(Missing(text, day, _time(entry.get("time"))))
    return tuple(found[:MAX_MISSING])


def from_context(value: object, issue_date: datetime.date) -> Context:
    """Read the assistant's answer; raise ValueError when it is not usable."""
    if not isinstance(value, Mapping) or value.get("version") != 1:
        raise ValueError("Invalid context answer")
    if _day(value.get("day")) != issue_date:
        raise ValueError("Context of another day")
    today = value.get("today")
    entries = today.get("tasks") if isinstance(today, Mapping) else None
    agreements = value.get("agreements")
    if not isinstance(entries, list) or not isinstance(agreements, list):
        raise ValueError("Invalid context answer")
    tasks = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        key, title = entry.get("key"), _line(entry.get("title"), 200)
        day, time = _day(entry.get("day")), _time(entry.get("time"))
        if (
            not isinstance(key, str)
            or not _KEY.fullmatch(key)
            or not title
            or day is None
        ):
            continue
        planned = entry.get("kind") == "planned"
        tasks.append(
            Reminder(
                keys=(key,),
                kind="todo",
                title=title,
                label=_line(title, _LABEL_CHARS),
                detail="任务清单" if time or planned else "任务清单，当天截止",
                day=day,
                time=time,
                owned=True,
                planned=planned,
            )
        )
    mutes = tuple(
        prefix
        for agreement in agreements
        if isinstance(agreement, Mapping)
        and isinstance(agreement.get("mutes"), list)
        for prefix in agreement["mutes"]
        if isinstance(prefix, str) and len(prefix) >= 3
    )
    unavailable = value.get("unavailable")
    missing = (
        frozenset(
            name for name in unavailable if name in ("today", "agreements")
        )
        if isinstance(unavailable, list)
        else frozenset()
    )
    return Context(tuple(tasks), mutes, _missing(value.get("missing")), missing)


def _muted(item: Reminder, mutes: Sequence[str]) -> bool:
    return bool(item.keys) and all(
        any(key.startswith(prefix) for prefix in mutes) for key in item.keys
    )


def _name(title: str) -> str:
    return _IGNORED.sub("", title).casefold()


def _merged(task: Reminder, mail: Reminder) -> Reminder | None:
    """The owner's task with what a mail adds to it, when both are one thing."""
    detail = mail.detail
    if not _name(task.title) or _name(task.title) != _name(mail.title):
        if not task.time or (task.day, task.time) != (mail.day, mail.time):
            return None
        # Same moment, other words: name both rather than guess.
        detail = _line(f"{mail.title}：{mail.detail}", _DETAIL_CHARS)
    return dataclasses.replace(
        task, keys=(*task.keys, *mail.keys), detail=detail or task.detail
    )


def _distinct(items: Sequence[Reminder]) -> list[Reminder]:
    """Fold a mail into the task the owner made for the same thing."""
    kept = [item for item in items if item.owned]
    mails = {(m.title, m.detail, m.day): m for m in items if not m.owned}
    for mail in mails.values():
        for index, task in enumerate(kept):
            merged = _merged(task, mail) if task.owned else None
            if merged:
                kept[index] = merged
                break
        else:
            kept.append(mail)
    return kept


def _shows_today(item: Reminder, today: datetime.date) -> bool:
    if item.day is None:
        return item.age_days <= (1 if item.kind == "todo" else 0)
    days = (item.day - today).days
    if item.kind == "event" or item.planned:
        return days == 0
    return 0 <= days <= 1 or (days < 0 and item.age_days == 0)


def _place(item: Reminder, today: datetime.date) -> tuple[int, str, str]:
    """Sort order and margin label: timed, due today, undated, tomorrow."""
    if item.day is None or item.day < today:
        return 2, "", "要办" if item.kind == "todo" else "邮件"
    if item.day > today:
        return 3, item.time or "~", f"明天 {item.time}".strip()
    return (0, item.time, item.time) if item.time else (1, "", "今天")


def _date_lead(day: datetime.date) -> str:
    return f"{day.month}/{day.day} 周{_WEEKDAYS[day.weekday()]}"


def _account_row(accounts: Sequence[Reminder]) -> list[tuple[str, str]]:
    names = list(dict.fromkeys(item.label for item in accounts))
    if not names:
        return []
    shown = "　".join(
        f"●{name.replace('　', ' ')}" for name in names[:MAX_ACCOUNTS]
    )
    more = len(names) - MAX_ACCOUNTS
    note = f"，另有 {more} 条没列出" if more > 0 else ""
    return [(f"账号｜{shown}", f"不是你自己做的才要处理{note}")]


def _dated(
    items: Sequence[Reminder], today: datetime.date, first: int, last: int
) -> list[Reminder]:
    """What falls that many days ahead and is not shown above, in order."""
    found = [
        item
        for item in items
        if item.day is not None
        and first <= (item.day - today).days <= last
        and not _shows_today(item, today)
    ]
    return sorted(
        found, key=lambda item: (str(item.day), item.time or "~", item.title)
    )


def _coming(
    items: Sequence[Reminder], today: datetime.date
) -> list[tuple[str, str]]:
    lasting = [item for item in items if item.owned or item.kind == "event"]
    new = [item for item in items if item not in lasting and item.age_days <= 1]
    dated = _dated([*lasting, *new], today, 1, COMING_DAYS)[:MAX_COMING]
    dated = dated or _dated(lasting, today, COMING_DAYS + 1, FAR_DAYS)[:MAX_FAR]
    return [
        (
            f"{_date_lead(item.day)}｜{item.time} {item.title}".replace(
                "｜ ", "｜"
            ),
            item.detail or item.title,
        )
        for item in dated
        if item.day is not None
    ]


def select(
    items: Sequence[Reminder],
    mutes: Sequence[str],
    today: datetime.date,
    maximum: int,
    missing: Sequence[Missing] = (),
) -> Selection:
    """Choose, order and word the reminders of one edition.

    A row's title is "<margin label>｜<text>", which rendering splits. The list
    of the coming week uses the same shape with a date as the label.
    """
    wanted = [item for item in items if not _muted(item, mutes)]
    accounts = [
        item for item in wanted if item.kind == "account" and not item.age_days
    ]
    others = _distinct([item for item in wanted if item.kind != "account"])
    due = sorted(
        (item for item in others if _shows_today(item, today)),
        key=lambda item: _place(item, today)[:2],
    )
    planned = [item for item in due if item.planned][:MAX_PLANNED]
    shown = [item for item in due if not item.planned or item in planned]
    shown = shown[:maximum]
    rows = [
        (
            f"{_MISSING_LABEL}｜{loss.text}",
            f"从 {loss.day.month}/{loss.day.day} {loss.time}".rstrip() + " 起",
        )
        for loss in missing
    ]
    rows += [
        (f"{_place(item, today)[2]}｜{item.title}", item.detail or item.title)
        for item in shown
    ]
    rows += [*_account_row(accounts), *_coming(others, today)]
    keys = dict.fromkeys(
        key for item in (*shown, *accounts) for key in item.keys
    )
    return Selection(
        items=[
            {"rank": rank, "title": title, "detail": detail}
            for rank, (title, detail) in enumerate(rows, 1)
        ],
        keys=list(keys)[:MAX_KEYS],
        omitted=len(due) - len(shown),
    )
