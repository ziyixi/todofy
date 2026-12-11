"""retention.tick on host SQLite: bounded deletes of expired rows, imported and
recent rows kept, mail_events never touched, and summaries kept: pending mail
that needs no action is only dismissed."""

import pytest

from tests.unit.host_support import NOW, HostProbe, host_probe

DAY = 86_400
HASH = "0" * 64


@pytest.fixture
def probe(monkeypatch: pytest.MonkeyPatch):
    with host_probe(monkeypatch) as p:
        yield p


def count(probe: HostProbe, table: str) -> int:
    return probe.sql(f"SELECT count(*) AS n FROM {table}")[0]["n"]


def seed_report(probe: HostProbe, day: str) -> None:
    probe.insert(
        "daily_reports",
        kind="summary",
        top_n=0,
        day=day,
        status="ok",
        payload_json="{}",
        task_count=1,
        window_start=0,
        window_end=0,
        computed_at=0,
    )


def test_expired_rows_go_and_everything_else_stays(probe: HostProbe) -> None:
    old = NOW - 400 * DAY
    probe.insert(
        "mail_events",
        source_id="mail-hero-personal",
        event_id="ancient",
        payload_hash=HASH,
        state="complete",
        created_at=old,
        updated_at=old,
    )
    probe.insert("summaries", event_id="old", created_at=NOW - 91 * DAY, subject="s", summary="x", model="m")
    probe.insert("summaries", event_id="recent", created_at=NOW - 89 * DAY, subject="s", summary="x", model="m")
    probe.insert("summaries", event_id="imported", created_at=old, subject="s", summary="x", model="m", imported=1)
    seed_report(probe, "2026-06-01")
    seed_report(probe, "2026-09-01")
    for created, request in ((NOW - 181 * DAY, "old"), (NOW - 179 * DAY, "recent")):
        probe.insert(
            "owner_actions",
            owner="owner@example.com",
            action_request_id=request,
            kind="dismiss",
            request_hash="h",
            created_at=created,
        )
    probe.insert("auth_failures", hour="2026-08-01T00", count=3)
    probe.insert("auth_failures", hour="2026-09-27T23", count=3)
    probe.insert("legacy_mail_text", event_id="legacy:gone", created_at=old, text="t", expires_at=NOW)
    probe.insert("legacy_mail_text", event_id="legacy:later", created_at=old, text="t", expires_at=NOW + 1)
    probe.insert("legacy_mail_text", event_id="legacy:forever", created_at=old, text="t")

    assert probe.call("/retention/tick", now=NOW)["more"] is False

    # Summaries are the Mailbox's mail: never deleted by age (the owner deletes mail).
    assert [row["event_id"] for row in probe.sql("SELECT event_id FROM summaries ORDER BY event_id")] == [
        "imported",
        "old",
        "recent",
    ]
    assert [row["day"] for row in probe.sql("SELECT day FROM daily_reports")] == ["2026-09-01"]
    assert [row["action_request_id"] for row in probe.sql("SELECT action_request_id FROM owner_actions")] == ["recent"]
    assert [row["hour"] for row in probe.sql("SELECT hour FROM auth_failures")] == ["2026-09-27T23"]
    assert [row["event_id"] for row in probe.sql("SELECT event_id FROM legacy_mail_text ORDER BY event_id")] == [
        "legacy:forever",
        "legacy:later",
    ]
    assert count(probe, "mail_events") == 1


def test_a_large_backlog_is_deleted_in_bounded_batches(probe: HostProbe) -> None:
    statements = [
        ["INSERT INTO auth_failures (hour, count) VALUES (?, 1)", [f"2026-01-{day:02d}T{hour:02d}"]]
        for day in range(1, 6)
        for hour in range(24)
    ]
    probe.call("/d1", statements=statements)
    assert count(probe, "auth_failures") == 120
    assert probe.call("/retention/tick", now=NOW)["more"] is True
    assert count(probe, "auth_failures") == 20
    assert probe.call("/retention/tick", now=NOW)["more"] is False
    assert count(probe, "auth_failures") == 0


def test_legacy_text_retention_days_deletes_old_imported_text(probe: HostProbe) -> None:
    probe.insert("legacy_mail_text", event_id="legacy:old", created_at=NOW - 31 * DAY, text="t")
    probe.insert("legacy_mail_text", event_id="legacy:young", created_at=NOW - 29 * DAY, text="t")

    assert probe.call("/retention/tick", now=NOW, vars={"LEGACY_TEXT_RETENTION_DAYS": "0"})["more"] is False
    assert count(probe, "legacy_mail_text") == 2

    assert probe.call("/retention/tick", now=NOW, vars={"LEGACY_TEXT_RETENTION_DAYS": "30"})["more"] is False
    assert [row["event_id"] for row in probe.sql("SELECT event_id FROM legacy_mail_text")] == ["legacy:young"]


def test_pending_mail_that_needs_no_action_is_dismissed_after_72_hours(probe: HostProbe) -> None:
    def mail(event_id: str, hours: int, brief: str | None, summary: str = "x", **columns: object) -> None:
        probe.insert(
            "summaries",
            event_id=event_id,
            created_at=NOW - hours * 3600,
            subject="s",
            summary=summary,
            model="m",
            brief=brief,
            **columns,
        )

    mail("receipt", 73, "订单已付款，无需操作。")
    mail("closing", 73, "合成订单已成交。", summary="合成订单已成交。\n确认单明日提供。无需操作。")
    mail("promo", 100, "Synthetic promotion. No action needed.")
    mail("young", 71, "订单已付款，无需操作。")
    mail("bill", 200, "自动扣款未付清，需在周五前补缴40元。")
    mail("unbriefed", 200, None)
    mail("converted", 200, "订单已付款，无需操作。", task_id="t", triaged_at=5)
    mail("imported", 200, "订单已付款，无需操作。", imported=1)

    assert probe.call("/retention/tick", now=NOW)["more"] is False

    rows = {row["event_id"]: row["triaged_at"] for row in probe.sql("SELECT event_id, triaged_at FROM summaries")}
    assert rows == {
        "receipt": NOW,
        "closing": NOW,
        "promo": NOW,
        "young": None,
        "bill": None,
        "unbriefed": None,
        "converted": 5,
        "imported": None,
    }
    assert count(probe, "summaries") == 8


def test_a_large_no_action_backlog_is_dismissed_in_bounded_batches(probe: HostProbe) -> None:
    statements = [
        [
            (
                "INSERT INTO summaries (event_id, created_at, subject, summary, model, brief)"
                " VALUES (?, ?, 's', 'x', 'm', ?)"
            ),
            [f"mail-{index}", NOW - 5 * DAY - index, "无需操作。"],
        ]
        for index in range(120)
    ]
    probe.call("/d1", statements=statements)
    assert probe.call("/retention/tick", now=NOW)["more"] is True
    assert probe.call("/retention/tick", now=NOW)["more"] is False
    assert probe.sql("SELECT count(*) AS n FROM summaries WHERE triaged_at IS NULL")[0]["n"] == 0
