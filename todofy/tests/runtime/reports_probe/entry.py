"""Test-only Worker that drives reports, the ledger's transition and retention directly (never shipped).

`tests/runtime/reports_probe/__init__.py` stages it next to a copy of
`worker/todofy`, so these modules run in real workerd with real D1 but without
the coordinator's alarm loop. POST routes take JSON arguments (``vars``
overrides Worker vars for that call, ``now`` is the Unix time the module sees);
the newsletter routes are the real ``reports.serve`` (what the object runs after
the gateway accepted the Basic credential) with an unlimited ``Budget`` as the
coordinator, answered the way the gateway turns a ``Result`` into HTTP, and read
overrides from the ``x-probe-vars`` header.
"""

import json
from dataclasses import replace
from typing import Any
from urllib.parse import urlsplit

from workers import Response, WorkerEntrypoint

from todofy.core.backoff import REPORT_ON_DEMAND_BUDGET
from todofy.core.vocab import EventState
from todofy.runtime import ledger, reports, retention
from todofy.runtime.http import Result

JSON = "application/json; charset=utf-8"


class Overlay:
    """The Worker env with some vars (or the DB binding) replaced, so one probe serves every scenario."""

    def __init__(self, env: Any, overrides: dict[str, Any]) -> None:
        self._env = env
        self._overrides = overrides

    def __getattr__(self, name: str) -> Any:
        return self._overrides[name] if name in self._overrides else getattr(self._env, name)


class FailingDb:
    """D1 whose ``prepare`` raises for any statement containing ``marker`` (a failed read), for the
    fallbacks that must survive one; every other statement goes to the real database."""

    def __init__(self, db: Any, marker: str) -> None:
        self._db = db
        self._marker = marker

    def prepare(self, sql: str) -> Any:
        if self._marker in sql:
            raise RuntimeError("injected D1 failure")
        return self._db.prepare(sql)

    def batch(self, statements: Any) -> Any:
        return self._db.batch(statements)


class Budget:
    """Stands in for the coordinator: its hourly report cap, Gemini token budget,
    precompute failure counts (``failures`` maps "kind/top_n/day" to a count),
    the largest token reservation it grants (``token_limit``; None: any) and
    on-demand report computation."""

    def __init__(
        self,
        env: Any,
        slots: bool = True,
        tokens: bool = True,
        failures: dict[str, int] | None = None,
        token_limit: int | None = None,
    ) -> None:
        self.env = env
        self.slots = slots
        self.tokens = tokens
        self.token_limit = token_limit
        self.failures = dict(failures or {})
        self.calls: list[list[Any]] = []

    def report_failures(self, kind: str, top_n: int, day: str) -> int:
        return self.failures.get(f"{kind}/{top_n}/{day}", 0)

    def count_report_failure(self, kind: str, top_n: int, day: str) -> None:
        self.calls.append(["failure", kind, top_n, day])

    def take_report_slot(self, now: int) -> bool:
        self.calls.append(["slot", now])
        return self.slots

    def reserve_tokens(self, tokens: int, now: int) -> bool:
        self.calls.append(["reserve", tokens, now])
        return self.tokens and (self.token_limit is None or tokens <= self.token_limit)

    def settle_tokens(self, reserved: int, used: int, now: int) -> None:
        self.calls.append(["settle", reserved, used, now])

    def record_step(self, point: Any, now: int) -> None:
        """Metrics are the coordinator's business; the probe only drives the modules."""

    async def compute_report(self, kind: str, top_n: int, now: int) -> tuple[int, Any]:
        """The coordinator's on-demand computation, as reports.serve calls it."""
        try:
            return 200, await reports.compute(
                self.env, self, kind, top_n, now, budget_ms=REPORT_ON_DEMAND_BUDGET * 1000
            )
        except reports.ReportError as exc:
            return exc.status, exc.code


def _http(result: Result) -> Response:
    """The gateway's response for a core result (gateway/src/coordinator.ts), with a fixed request ID."""
    wire = result.wire()
    headers = {"content-type": JSON}
    if wire["retry_after"] is not None:
        headers["retry-after"] = str(wire["retry_after"])
    if wire["error"] is None:
        return Response(wire["body"], status=wire["status"], headers=headers)
    envelope = {"error": wire["error"] | {"request_id": "0" * 16}}
    return Response(json.dumps(envelope, ensure_ascii=False), status=wire["status"], headers=headers)


class Default(WorkerEntrypoint):
    async def fetch(self, request: Any) -> Response:
        path = urlsplit(request.url).path
        if path == "/health":
            return Response("ok")
        if request.method == "GET" and path in ("/api/summary", "/api/recommendation"):
            env = Overlay(self.env, json.loads(request.headers.get("x-probe-vars") or "{}"))
            return _http(await reports.serve(env, Budget(env), path.removeprefix("/api/"), urlsplit(request.url).query))
        args = json.loads(await request.text())
        overrides: dict[str, Any] = dict(args.get("vars", {}))
        if marker := args.get("fail_sql"):
            overrides["DB"] = FailingDb(self.env.DB, marker)
        env = Overlay(self.env, overrides)
        budget = Budget(
            env, args.get("slots", True), args.get("tokens", True), args.get("failures"), args.get("token_limit")
        )
        data: dict[str, Any] = {}
        match path:
            case "/d1":
                results = await self.env.DB.batch(
                    [self.env.DB.prepare(sql).bind(*params) for sql, params in args["statements"]]
                )
                data["results"] = [[dict(row) for row in result.results] for result in results]
            case "/reports/compute":
                try:
                    data["report"] = await reports.compute(
                        env, budget, args["kind"], args["top_n"], args["now"], budget_ms=args["budget_ms"]
                    )
                except reports.ReportError as exc:
                    data["error"] = [exc.status, exc.code]
            case "/reports/tick":
                data["next"] = await reports.tick(env, budget, args["now"])
            case "/reports/latest":
                data["latest"] = await reports.latest(self.env.DB)
            case "/ledger/transition":
                # ledger.transition from a row snapshot whose state and version the test chooses.
                row = await ledger.get(self.env.DB, args["source_id"], args["event_id"])
                if row is None:
                    raise LookupError("the test names an event it stored")
                snapshot = replace(row, state=EventState(args["from_state"]), version=args["version"])
                action = ledger.OwnerAction(**args["action"]) if args.get("action") else None
                moved = await ledger.transition(
                    self.env.DB,
                    snapshot,
                    EventState(args["to"]),
                    actor=args["actor"],
                    now=args["now"],
                    code=args.get("code", ""),
                    action=action,
                )
                data["moved"] = moved is not None
            case "/retention/tick":
                data["more"] = await retention.tick(self.env.DB, env, args["now"])
            case _:
                return Response("not found", status=404)
        data["budget"] = budget.calls
        return Response(json.dumps(data, ensure_ascii=False), headers={"content-type": "application/json"})
