"""The summary text of one mail event, and the times the APIs write.

Byte-compatible with the Go worker (mail_inbox_worker.go:120-173 @ 6c46ed4)
except for one deliberate fix: a stray ``#tag`` becomes a single space instead
of ``<removed tag>``. The Todoist task description Todofy wrote until 2026-10-21
(``**FROM:`` ... ``**SUBJECT: `` ..., the summary, then ``Mail Hero event: <id>``)
survives only in older rows' ``todo_body`` and in imported summaries.
"""

import re
from datetime import UTC, datetime

from .contract import MailEvent, utf8_len
from .model_input import SUMMARY_TEXT_MAX_BYTES, summary_text_cut

NO_SUBJECT = "(No subject)"
# The subject line of that task description, which tools/legacy_migration reads from the retired Go cache.
SUBJECT_LABEL = "**SUBJECT: "

# Go's RE2 \s is ASCII-only [\t\n\f\r ]; Python's \s would also eat Unicode spaces.
_TAG = re.compile(r"[\t\n\f\r ]#[a-zA-Z0-9]{1,10}[\t\n\f\r ]")
# A link in a summary of untrusted mail: written as its host only, so Tasks and the daily brief show no address to
# follow. A scheme (or www.), the host and the rest up to a space, a bracket, a quote or a non-ASCII character; nothing
# after the prefix can fail, so the match is linear in the summary's length. No IGNORECASE: it would fold ASCII letters
# into the excluded non-ASCII range (s and U+017F).
_URL = re.compile(
    r"(?<![A-Za-z0-9])(?:[Hh][Tt][Tt][Pp][Ss]?://|(?=[Ww]{3}\.))([A-Za-z0-9._~%:@-]{0,253})"
    r"[^\x00-\x20\x7f-\U0010ffff<>\"'()\[\]]*"
)


def rfc3339(moment: datetime) -> str:
    """UTC, whole seconds, ``Z`` suffix: Go's ``time.RFC3339`` output."""
    t = moment.astimezone(UTC)
    return f"{t.year:04d}-{t.month:02d}-{t.day:02d}T{t.hour:02d}:{t.minute:02d}:{t.second:02d}Z"


def content_notice(event: MailEvent) -> str:
    """Disclosure that Mail Hero cut the body, or that the summary read only its first SUMMARY_TEXT_MAX_BYTES (one
    line each); empty for a complete body."""
    notices = []
    if event.text_truncated:
        notices.append(
            f"正文不完整：原文 {event.original_text_bytes} bytes，"
            f"仅收到前 {utf8_len(event.text)} bytes，摘要可能遗漏尾部内容。"
        )
    if summary_text_cut(event):
        notices.append(f"正文较长：摘要只读取了前 {SUMMARY_TEXT_MAX_BYTES} bytes，可能遗漏尾部内容。")
    return "\n".join(notices)


def _link_host(match: re.Match[str]) -> str:
    host = match.group(1).rsplit("@", 1)[-1].split(":", 1)[0].strip(".").lower()
    return f"[链接: {host}]" if host else "[链接]"


def clean_summary(model_output: str, event: MailEvent) -> str:
    """Strip tag-like tokens Todoist would turn into labels, write each link as its host; restate any truncation."""
    summary = _URL.sub(_link_host, _TAG.sub(" ", model_output))
    notice = content_notice(event)
    return f"{notice}\n\n{summary}" if notice else summary
