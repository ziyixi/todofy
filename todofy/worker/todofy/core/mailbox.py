"""Mail's domain rules (docs/mail-api.md): what the Mail entry answers about a mail Todofy keeps.

A mail item is a Mail Hero event Todofy summarised (its ``summaries`` row): its ID is the event ID, its task the ID
of the Tasks task it was converted to. Its brief is one plain sentence, the first line the summary prompt asks for
(core/prompts.SUMMARY_EMAIL); ``brief_of`` reads it from any summary, older ones included. Todofy keeps no task
fields: Tasks converts a mail itself and owns the categories it files with (runtime/mail.py).
"""

import hashlib
import json
import re
from base64 import b64decode, urlsafe_b64encode
from collections.abc import Mapping
from typing import Any

# What a read takes of a summary to find its brief: substr(summary, 1, 600).
BRIEF_SOURCE_CHARS = 600
# A brief is cut at this many characters, the last one an ellipsis.
MAX_BRIEF_CHARS = 60
# Lines that are never the brief: the truncation notice (core/render.content_notice), the header of a Todoist task
# description, which older imported summaries carry, and the separator under it.
_NOTICE = "正文不完整："
_HEADERS = ("**FROM:", "**DATE:", "**RECEIVED:", "**SUBJECT:")
_RULE = re.compile(r"^([=\-*_])\1{2,}$")
_LEADING_MARK = re.compile(r"^(?:[-*>]|\d{1,3}[.)])\s+")
_SENTENCE = re.compile(r"[。！？]|[.!?](?=\s|$)")
_ENDS = ("。", "！", "？", ".", "!", "?")


def item_etag(row: Mapping[str, Any]) -> str:
    """The immutable summary identity and its mutable task/triage link, without reading the full text."""
    values = [row[key] for key in ("event_id", "created_at", "subject", "task_id", "triaged_at")]
    return hashlib.sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


def page_cursor(token: str) -> tuple[int, str]:
    """One bounded, opaque keyset cursor; empty starts before the newest row."""
    if not token:
        return 2**52, ""
    try:
        if len(token) > 256:
            raise ValueError
        at, event_id = json.loads(b64decode(token, altchars=b"-_", validate=True))
        if type(at) is not int or not 0 <= at < 2**52 or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", event_id):
            raise ValueError
        return at, event_id
    except (ValueError, TypeError):
        raise ValueError("BAD_REQUEST") from None


def next_page(row: dict) -> str:
    value = json.dumps([row["created_at"], row["event_id"]], separators=(",", ":")).encode()
    return urlsafe_b64encode(value).decode()


def _heading(line: str) -> bool:
    """A line that names a section rather than says something: a markdown heading, a wholly bold line that is no
    sentence (a bold sentence is still the brief), or a short line that ends in a colon."""
    bold = len(line) > 4 and line.startswith("**") and line.endswith("**") and not line[:-2].endswith(_ENDS)
    return line.startswith("#") or bold or (len(line) <= 20 and line.endswith(("：", ":")))


def _plain(line: str) -> str:
    """The line without markdown: list and quote marks first, then bold, underline and code marks; one space for
    each run of whitespace."""
    while (stripped := _LEADING_MARK.sub("", line)) != line:
        line = stripped
    for mark in ("**", "__", "`"):
        line = line.replace(mark, "")
    return " ".join(line.split())


def brief_of(text: str) -> str:
    """The one-sentence brief of a summary, or "" when it has none (the Mailbox then shows the title alone).

    The first line of the first BRIEF_SOURCE_CHARS characters that is not blank, a notice, a header, a rule or a
    heading, without markdown, up to the end of its first sentence (。！？, or .!? before a space or the line's
    end), at most MAX_BRIEF_CHARS characters.
    """
    for raw in text[:BRIEF_SOURCE_CHARS].splitlines():
        line = raw.strip()
        if not line or line.startswith((_NOTICE, *_HEADERS)) or _RULE.match(line) or _heading(line):
            continue
        line = _plain(line)
        if not line:
            continue
        end = _SENTENCE.search(line)
        sentence = line[: end.end()] if end else line
        if len(sentence) > MAX_BRIEF_CHARS:
            sentence = sentence[: MAX_BRIEF_CHARS - 1] + "…"
        return sentence
    return ""


# ---- whether a mail asks the owner to act --------------------------------------------------------------------

# The phrases a summary uses when its mail asks nothing of the owner: a receipt, a confirmation, a notice or a
# promotion (core/prompts.SUMMARY_EMAIL asks for the first; the others are what earlier summaries wrote). A mail needs
# no action when its stored brief ends with one, or when one ends a sentence or a line anywhere in its stored summary:
# the prompt asks for the phrase at the end of the first line, but the model often closes the second line with it
# ("…这是推广内容，无需操作。"), which the brief, the first sentence, never shows. Python and the D1 filter
# (core/sql/mailbox.no_action) read the same stored columns, so an item's needs_action and the filter always agree. A
# summary without the phrase, an empty one or a missing one needs action: a doubt keeps the mail in front of the owner.
NO_ACTION = (
    "无需操作",
    "无需处理",
    "无需行动",
    "仅供阅读",
    "No action needed",
    "No action required",
    "无需处理事项",
    "无必办事项",
    "无需立即处理",
    "无需立即操作",
    "无需必须操作",
    "无需必须处理",
    "无需必须办理",
    "无需必须处理的事项",
    "无必须处理事项",
    "无明确待办",
    "无需回复",
)
# What may follow the phrase at the end of the text: a full stop, an exclamation mark or spaces, stripped before the
# comparison.
NO_ACTION_TRAILING = "。.!！ "
# What follows the phrase where it ends a sentence or a line inside the text.
NO_ACTION_ENDS = "。.!！\n"


def _says_no_action(text: str, *, anywhere: bool) -> bool:
    if text.rstrip(NO_ACTION_TRAILING).endswith(NO_ACTION):
        return True
    return anywhere and any(phrase + end in text for phrase in NO_ACTION for end in NO_ACTION_ENDS)


def needs_action(brief: str | None, summary: str | None = None) -> bool:
    """Whether a stored mail leaves the owner something to do: False only when its brief ends with a NO_ACTION phrase
    or its summary has one at the end of a sentence or a line."""
    return not (_says_no_action(brief or "", anywhere=False) or _says_no_action(summary or "", anywhere=True))


# ---- the Mail entry's requests ---------------------------------------------------------------------------------

ID = re.compile(r"^[a-zA-Z0-9_-]{1,100}$")


def check_id(value: str) -> str:
    """A mail or task ID a request names; never a browser's temporary ID (tmp-…)."""
    if not ID.fullmatch(value) or value.startswith("tmp-"):
        raise ValueError("BAD_REQUEST")
    return value
