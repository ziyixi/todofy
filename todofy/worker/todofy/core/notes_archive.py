"""The pure parts of the daily mail report's archive copy (runtime/notes_archive.py sends it).

Once a day's summary is stored (``ok``), its copy goes to the notes application's ArchiveDocument (proto/notes/v1)
through the core's NOTES_ARCHIVE service binding, whose props name the source ``todofy``: one document per UTC day
(key ``daily-report:<day>``) in Todofy's own archive notebook, under a folder per month. The document holds the
summary, its four categories as headings, and the same day's stored recommendation as a numbered list. The notes
application keeps the document (no caller reads that notebook) and answers ``unchanged`` for a copy it has; a
recompute that replaced the day's row sends the new text and the document is updated.

- The copy is a mirror: nothing is read back and Todofy's own reports, newsletter answers and Mail never wait on it.
- A step reads the two newest stored reports and calls the binding only when their copy's fingerprint changed; it
  runs at most every CHECK_S, after a failure RETRY_BASE_S doubling to RETRY_MAX_S, after a refusal REFUSED_S.
- The summary's text is the model's plain text (prompts.SUMMARY_RANGE): every Markdown character is escaped, so the
  document shows exactly that text.
"""

import hashlib
import json
import re
from dataclasses import asdict, dataclass
from typing import Any

FORMAT = 1
CHECK_S = 30 * 60
RETRY_BASE_S = 60
RETRY_MAX_S = 6 * 3600
REFUSED_S = 86_400
NOTE_ID = re.compile(r"[0-9]{14}-[0-9a-z]{7}\Z")
OUTCOMES = frozenset({"created", "updated", "unchanged", "skipped"})
# The categories prompts.SUMMARY_RANGE writes, each on its own line.
CATEGORIES = {"Urgent": "紧急", "Important": "重要", "Normal": "一般", "Low Priority": "低优先级"}
MAX_MARKDOWN = 190_000
MAX_TITLE = 200

_ESCAPE = re.compile(r"([\\`*_\[\]()<>#|~$=^{}])")
_LINE_START = re.compile(r"^(\s*)([-+]|[0-9]+[.)])(?=\s|$)", re.MULTILINE)
# A day as the report's computed_at names it (UTC RFC 3339).
_DAY = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}\Z")


@dataclass
class State:
    """The object's record of the copy: the fingerprint sent last, when to look again and the last failure."""

    sent: str = ""
    document_id: str = ""
    next_at: int = 0
    attempts: int = 0
    error: str = ""

    def doc(self) -> dict[str, Any]:
        return asdict(self)


def load_state(doc: Any) -> State:
    """A stored state; ValueError for anything this release did not write."""
    if not isinstance(doc, dict) or set(doc) != set(State.__dataclass_fields__):
        raise ValueError("notes_archive_state")
    state = State(**doc)
    if not (
        isinstance(state.sent, str)
        and isinstance(state.document_id, str)
        and isinstance(state.error, str)
        and type(state.next_at) is int
        and type(state.attempts) is int
        and state.attempts >= 0
    ):
        raise ValueError("notes_archive_state")
    return state


def escape(text: str) -> str:
    """Plain text as Markdown that reads back as the same text."""
    text = _ESCAPE.sub(r"\\\1", text)
    return _LINE_START.sub(lambda m: m.group(1) + m.group(2)[:-1] + "\\" + m.group(2)[-1], text)


def summary_markdown(summary: str) -> str:
    """The summary's lines: a category line becomes a heading, every other non-blank line a paragraph."""
    parts = []
    for raw in summary.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line in CATEGORIES:
            parts.append(f"## {line}（{CATEGORIES[line]}）")
        else:
            parts.append(escape(line))
    return "\n\n".join(parts)


def _one_line(text: str) -> str:
    return " ".join(str(text).split())


def recommendation_markdown(tasks: list[dict[str, Any]]) -> str:
    lines = ["## 今日推荐"]
    for task in sorted(tasks, key=lambda item: item.get("rank", 0)):
        title = escape(_one_line(task.get("title", "")))
        reason = escape(_one_line(task.get("reason", "")))
        lines.append(f"{int(task.get('rank', 0))}\\. **{title}**" + (f"：{reason}" if reason else ""))
    return "\n\n".join(lines)


def request(summary: Any, recommendation: Any) -> dict[str, Any] | None:
    """The day's ArchiveDocumentRequest, or None when there is no usable summary to keep.

    ``summary`` and ``recommendation`` are the stored payloads (todofy.report.v1 wire JSON) or None; only an ``ok``
    summary is kept, and the recommendation only when it is ``ok`` and of the same day.
    """
    if not isinstance(summary, dict) or summary.get("status") != "ok":
        return None
    day = str(summary.get("computed_at", ""))[:10]
    text = summary.get("summary")
    if not _DAY.match(day) or not isinstance(text, str) or not text.strip():
        return None
    count = summary.get("task_count")
    header = " · ".join(
        part
        for part in (
            f"窗口：{summary.get('window_start', '')} – {summary.get('window_end', '')}",
            f"邮件 {count} 封" if isinstance(count, int) else "",
            f"模型 {escape(str(summary.get('model', '')))}" if summary.get("model") else "",
        )
        if part
    )
    parts = ["> " + header, summary_markdown(text)]
    attributes = {"kind": "daily-report", "day": day, "mail-count": str(count), "model": str(summary.get("model", ""))}
    if (
        isinstance(recommendation, dict)
        and recommendation.get("status") == "ok"
        and str(recommendation.get("computed_at", ""))[:10] == day
        and isinstance(recommendation.get("tasks"), list)
        and recommendation["tasks"]
    ):
        tasks = [task for task in recommendation["tasks"] if isinstance(task, dict)]
        parts.append(recommendation_markdown(tasks))
        attributes["recommended"] = str(len(tasks))
    markdown = "\n\n".join(parts)
    if len(markdown) > MAX_MARKDOWN:
        markdown = markdown[:MAX_MARKDOWN].rsplit("\n\n", 1)[0] + "\n\n（正文过长，此处截断。）"
    return {
        "key": f"daily-report:{day}",
        "title": f"{day} 邮件日报"[:MAX_TITLE],
        "folders": [day[:7]],
        "markdown": markdown,
        "attributes": {name: value[:2000] for name, value in attributes.items() if value},
    }


def fingerprint(value: dict[str, Any]) -> str:
    """What decides whether the copy is sent again: the request and this module's FORMAT."""
    text = json.dumps([FORMAT, value], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()


def retry_delay(attempts: int) -> int:
    """Seconds before the next try after ``attempts`` failures in a row (at least one)."""
    return min(RETRY_MAX_S, RETRY_BASE_S * 2 ** min(max(attempts, 1) - 1, 16))


def answer_valid(answer: Any) -> bool:
    """Whether ArchiveDocument's answer is a document ID and a known outcome."""
    return (
        isinstance(answer, dict)
        and isinstance(answer.get("document_id"), str)
        and NOTE_ID.match(answer["document_id"]) is not None
        and answer.get("outcome") in OUTCOMES
    )


def refusal(message: str) -> str:
    """The notes application's refusal a rejection names (``invalid_input``, ``daily_limit``) or ''."""
    for code in ("invalid_input", "daily_limit", "permission_denied"):
        if code in message:
            return code
    return ""
