"""Shared setup for the reports and retention runtime tests.

They drive the modules through the reports probe (tests/runtime/reports_probe)
against the loopback Gemini fake, with real D1 in workerd. Test modules import
``probe_fixture`` and ``clean_fixture``: each module gets its own probe, and every
test starts from empty tables and fakes.
"""

import hashlib
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

import pytest
from ziyixi_proto.wire_json import WireJsonError

from tests.core_constants import recommendation_report_valid, summary_report_valid
from tests.fakes.model_router_fake import ModelRouterFake
from tests.runtime.harness import Worker
from tests.runtime.reports_probe import start_probe

MODEL = "gemini-probe"
PUBLIC_HOST = "todofy.example"
NEWSLETTER = ("newsletter", "correct horse")
ROTATED = ("newsletter", "battery staple")
TABLES: tuple[str, ...] = (
    "mail_events",
    "summaries",
    "daily_reports",
    "owner_actions",
    "auth_failures",
    "legacy_mail_text",
)
TABLES += ("event_transitions",)
# 2026-09-28T15:00:00Z, after the 13:30 precompute time.
NOW = int(datetime(2026, 9, 28, 15, tzinfo=UTC).timestamp())


def digest(user: str, password: str) -> str:
    return hashlib.sha256(f"{user}:{password}".encode()).hexdigest()


class Probe:
    def __init__(self, worker: Worker, gemini: ModelRouterFake) -> None:
        self.worker = worker
        self.gemini = gemini

    def call(self, path: str, **args: Any) -> dict[str, Any]:
        response = self.worker.hooks.post(path, json=args)
        assert response.status_code == 200, response.text
        return response.json()

    def sql(self, sql: str, *params: Any) -> list[dict[str, Any]]:
        return self.call("/d1", statements=[[sql, list(params)]])["results"][0]

    def insert(self, table: str, **row: Any) -> None:
        self.sql(f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})", *row.values())


@pytest.fixture(scope="module", name="probe")
def probe_fixture(tmp_path_factory: pytest.TempPathFactory) -> Iterator[Probe]:
    gemini = ModelRouterFake()
    variables = {
        "MODEL_ROUTER_FAKE_ORIGIN": gemini.url,
        "GEMINI_MODELS": MODEL,
        "MODEL_TIMEOUT_MS": "5000",
        "REPORT_BASIC_AUTH_SHA256": f"{digest(*NEWSLETTER)},{digest(*ROTATED)}",
        "TODOFY_PUBLIC_HOST": PUBLIC_HOST,
    }
    try:
        for worker in start_probe(tmp_path_factory.mktemp("reports-probe"), variables):
            yield Probe(worker, gemini)
    finally:
        gemini.close()


@pytest.fixture(autouse=True, name="clean")
def clean_fixture(probe: Probe) -> Probe:
    probe.gemini.reset()
    probe.call("/d1", statements=[[f"DELETE FROM {table}", []] for table in TABLES])
    return probe


def idl_errors(name: str, instance: Any) -> list[str]:
    """What keeps a ledger reader's dict from being the todofy.ui.v1 message the owner API answers with it
    (core/owner_ui.py maps it, and the codec checks every rule as it writes): LatestReports, whose stored reports
    must read as todofy.report.v1 messages."""
    try:
        match name:
            case "LatestReports":
                if instance["summary"] is not None and not summary_report_valid(instance["summary"]):
                    return ["summary"]
                return [
                    f"recommendations[{index}]"
                    for index, report in enumerate(instance["recommendations"])
                    if not recommendation_report_valid(report)
                ]
            case _:
                raise AssertionError(f"no todofy.ui.v1 mapping for {name}")
    except (WireJsonError, KeyError, TypeError, ValueError) as error:
        return [f"{type(error).__name__}: {error}"]
    return []
