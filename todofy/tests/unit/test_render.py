import json
from datetime import datetime

import pytest

from todofy.core.contract import parse_mail_event
from todofy.core.render import clean_summary, content_notice, rfc3339


def event_from(payload):
    return parse_mail_event(json.dumps(payload, ensure_ascii=False).encode())


@pytest.mark.parametrize(
    ("model_output", "expected"),
    [
        ("Reply #urgent today", "Reply today"),
        ("Tags #a #b end", "Tags #b end"),  # non-overlapping, like Go's ReplaceAllString
        ("Line\n#todo\nnext", "Line next"),
        ("Keep#inline and #toolongtag11 and C# code", "Keep#inline and #toolongtag11 and C# code"),
        ("中文　#tag　文本", "中文　#tag　文本"),  # RE2 \s is ASCII-only
    ],
)
def test_hashtag_becomes_a_single_space(payload, model_output, expected):
    """Deliberate change (v2 §5.3): Go wrote '<removed tag>' instead of a space."""
    summary = clean_summary(model_output, event_from(payload))
    assert summary == expected
    assert "<removed tag>" not in summary


def test_truncation_notice_reaches_the_summary(payload):
    """Go: mail_content_policy_test.go:63 TestMailTruncatedBodyNoticeSurvivesSummaryAndTask."""
    payload["message"] |= {"text": "中文🙂", "text_truncated": True, "original_text_bytes": 300_000}
    event = event_from(payload)
    notice = "正文不完整：原文 300000 bytes，仅收到前 10 bytes，摘要可能遗漏尾部内容。"
    assert content_notice(event) == notice
    summary = clean_summary("Synthetic summary", event)
    assert summary == f"{notice}\n\nSynthetic summary"


def test_date_prefers_sent_at_and_is_utc_whole_seconds():
    assert rfc3339(datetime.fromisoformat("2026-09-23T08:30:15.987-07:00")) == "2026-09-23T15:30:15Z"
    assert rfc3339(datetime.fromisoformat("0999-01-02T03:04:05Z")) == "0999-01-02T03:04:05Z"


@pytest.mark.parametrize(
    ("model_output", "expected"),
    [
        ("Reset at https://login.example.test/reset?x=1 now", "Reset at [链接: login.example.test] now"),
        ("访问https://a.example.test/路径获取", "访问[链接: a.example.test]路径获取"),
        ("See www.Example.test, then", "See [链接: www.example.test] then"),
        ("Via http://user:pw@host.example.test:8443/x.", "Via [链接: host.example.test]"),
        ("(HTTPS://b.example.test/Kks)", "([链接: b.example.test])"),
        ("Bare https:// and ftp://c.example.test stay", "Bare [链接] and ftp://c.example.test stay"),
        ("No link, xwww.example.test", "No link, xwww.example.test"),
    ],
)
def test_a_link_in_a_summary_is_written_as_its_host(payload, model_output, expected):
    assert clean_summary(model_output, event_from(payload)) == expected


def test_a_long_body_is_summarized_from_its_first_48_kib_and_says_so(payload):
    from todofy.core.model_input import SUMMARY_TEXT_MAX_BYTES, summary_content

    # A three-byte character straddles the cut: it is left out whole.
    payload["message"] |= {"text": "a" * (SUMMARY_TEXT_MAX_BYTES - 1) + "中" + "b" * 10}
    event = event_from(payload)
    assert summary_content(event) == "a" * (SUMMARY_TEXT_MAX_BYTES - 1)
    notice = f"正文较长：摘要只读取了前 {SUMMARY_TEXT_MAX_BYTES} bytes，可能遗漏尾部内容。"
    assert content_notice(event) == notice
    assert clean_summary("Synthetic summary", event) == f"{notice}\n\nSynthetic summary"
    payload["message"] |= {"text": "a" * SUMMARY_TEXT_MAX_BYTES}
    assert summary_content(event_from(payload)) == "a" * SUMMARY_TEXT_MAX_BYTES
    assert content_notice(event_from(payload)) == ""
