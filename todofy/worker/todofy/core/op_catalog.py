"""ops.catalog.v1 rules for Todofy (proto/ops/catalog/v1/op_catalog.proto): the operation runs Home starts and reads on
the gateway's ``Ops`` entrypoint beside ops-v1 (capability ``op_catalog``). Pure stdlib, host-tested; the run ledger
and the work are runtime/op_catalog.py's.

Inputs are read strictly with the contract's rules (``from_wire``) and every answer is written by the wire codec
(``to_wire``): codes, timestamps and counts, never an event's ID, subject or summary. A run is idempotent per
``run_id`` while the ledger keeps it (a started run RUN_RETENTION_MS, a refused one REFUSED_RETENTION_MS): the same
input answers the same run, a refused one too; another input is refused with ``run_id_reused``.

Todofy offers two operations. ``retry_stuck_events`` (no target, no until): its run takes at most MAX_EVENTS events
whose automatic retries stopped after a model failure (``failed_summary`` with a code of MODEL_FAILURE_CODES, real mail
only), the least recently written first (mail a run just tried goes behind the rest, so mail that keeps failing never
holds newer mail back), and gives each one more summary attempt: the alarm's usual step, one event an invocation and
only when no due mail waits, so intake and new mail go on. An attempt that fails puts the event back where it was
(``failed_summary``, the new code), and so does the next alarm's recovery for an attempt the object lost midway
(``summary_failed``): a run never starts another round of automatic retries. Nothing pauses.

Model spend is capped per run at OPERATION_TABLE's ``model_microusd``: each attempt is accounted at Model Router's
estimate (model.py's ``cost_microusd``), and the run starts no attempt once its account reaches the cap (it ends
``spend_cap``) or once an attempt's cost was not reported, an attempt the object lost midway included (it ends
``cost_unknown``): so it spends at most the cap plus the one attempt that reached it. An unreported cost on the last
event's attempt stops nothing more, so that run ends ``succeeded`` (every event had its turn) and only
``cost_unknown_attempts`` tells it apart. Its attempts also spend from the UTC day's Gemini token budget, but only while
the day's use of it (every summary and report, reserved and used) stays within TOKEN_SHARE_PERCENT of it: the rest is
left for new mail and reports, so a run never holds up real processing (a fallback model's tokens can overshoot the
share by about one attempt). An attempt the share does not hold ends the run ``llm_budget_exhausted``, its event
untouched.

A run is refused (never started) with ``unknown_op``; ``invalid_argument`` (a target or an until); ``maintenance`` or
``processing_paused`` (the deployment switches: the alarm then summarizes nothing); ``daily_cap`` (``per_utc_day`` runs
started this UTC day, failed ones included); ``busy`` (a run is queued or running); ``llm_budget_exhausted`` (the run's
share of the day's token budget holds no summary); ``nothing_stuck`` (no such event). An accepted run is ``queued``
until its first event's turn, ``running`` until every event had its attempt (``succeeded``) or a rule above stopped it
(``failed``: ``spend_cap``, ``cost_unknown``, ``llm_budget_exhausted``; ``maintenance`` or ``processing_paused`` when a
deployment turned a switch on meanwhile; ``run_expired`` after RUN_EXPIRY_MS). Counters: ``events`` it took,
``completed``, ``failed`` (attempted, still failing), ``skipped`` (no longer stuck when its turn came),
``spent_microusd`` (the estimates Model Router reported) and ``cost_unknown_attempts`` (attempts whose cost it did not
report, or that the object lost after their call may have run; ``spent_microusd`` leaves them out); on a stopped run the
rest were not attempted. While ``pause_processing`` holds processing, a new run is refused ``op_paused`` (after
``processing_paused``) and an unfinished one ends ``op_paused``.

``pause_processing`` (T2, no target, an until within PAUSE_MAX_HOURS) holds processing until its until, as the
deployment switch ``PROCESSING_PAUSED`` does: mail is still taken over and stored, summaries wait. What the alarm obeys
is the switch or this hold, the stricter (contracts/ops-v1 IMPLEMENTATION.md section 1). The hold lives in the object's
SQLite (runtime/ops.py ``ops_pause``) beside the guard: never D1 or a backup, so a new database leaves it and the switch
stays the hold a restore relies on. A run whose until is after now holds processing until then, in place of the hold in
force (the last writer wins, sooner or later); one whose until is at or before now ends the hold now (counter ``ended``,
1 when one was in force). Either reads ``succeeded`` at once, a holding run with ``effect_until``. It is refused with
``invalid_argument`` (a target, or no until), ``until_too_far`` (more than PAUSE_MAX_HOURS ahead) and ``maintenance``
(an end too: the hold then ends by itself).
"""

import json
from dataclasses import asdict, dataclass, field, fields
from datetime import UTC, datetime
from typing import Any, NoReturn

from ziyixi_proto.ops.catalog.v1 import op_catalog_pb as pb
from ziyixi_proto.wire_json import WireJsonError, from_wire, to_wire

from .ops import InvalidInput, OpsError, compact, parse_timestamp_ms, timestamp_ms
from .vocab import MODEL_FAILURE_CODES, EventState

HOUR_MS = 3_600_000
DAY_MS = 24 * HOUR_MS
RETRY_STUCK_EVENTS = "retry_stuck_events"
PAUSE_PROCESSING = "pause_processing"
# The longest hold of one pause_processing run: mail waits a day at most, and the next UTC day's Gemini budget is still
# whole when it ends.
PAUSE_MAX_HOURS = 24


@dataclass(frozen=True, slots=True)
class Operation:
    """What this code holds of an operation, as todofy/app.toml ``[[operations]]`` declares it (docs/service-catalog.md
    "Operations"; tests/unit/test_op_catalog_declared.py compares the two): tier, undo kind, target kind and longest
    until (None: it refuses one), its own runs per UTC day, who may ask (None: anyone) and its model spend cap."""

    tier: str
    undo: str
    target: str | None
    until_max_hours: int | None
    per_utc_day: int | None
    via: tuple[str, ...] | None
    model_microusd: int


# The operations Todofy runs; any other op is refused with ``unknown_op``.
OPERATION_TABLE = {
    RETRY_STUCK_EVENTS: Operation(
        tier="T1",
        undo="idempotent",
        target=None,
        until_max_hours=None,
        # Repeating the same attempts more often helps no one; the day spends at most three caps.
        per_utc_day=3,
        via=None,
        model_microusd=200_000,
    ),
    PAUSE_PROCESSING: Operation(
        tier="T2",
        undo="expires",
        target=None,
        until_max_hours=PAUSE_MAX_HOURS,
        per_utc_day=None,
        via=None,
        model_microusd=0,
    ),
}
# The events one run takes: with the alarm's one step an invocation, a run ends within minutes once no mail waits.
MAX_EVENTS = 10
# A finished run is kept this long after it started; within it a repeated run_id answers the recorded run.
RUN_RETENTION_MS = 30 * DAY_MS
# A refused run is kept this long: a caller repeats a run_id within minutes, and refusals never fill the long window.
REFUSED_RETENTION_MS = DAY_MS
# Safety bounds of the ledger within those windows, far above Home's use: one for started runs, one for refused ones,
# so a burst of refusals never blocks a run that may start.
MAX_RUNS = 1000
MAX_REFUSED = 1000
# A run still unfinished this long after it started ends ``run_expired``, so a run whose steps keep failing (D1 down,
# say) never holds ``busy`` for good. Its attempts wait only behind due mail and a backup's lease.
RUN_EXPIRY_MS = 12 * 3_600_000
# A run's attempts reserve Gemini tokens only while the UTC day's use of the token budget stays within this share of
# it, so new mail and reports always keep the rest (an app constant, like the limits above).
TOKEN_SHARE_PERCENT = 50

QUEUED, RUNNING, SUCCEEDED, FAILED, REFUSED = "queued", "running", "succeeded", "failed", "refused"


def _invalid() -> NoReturn:
    raise InvalidInput(OpsError.INVALID_INPUT)


def _read(cls: type, value: Any) -> Any:
    try:
        return from_wire(cls, value, strict=True).message
    except WireJsonError:
        _invalid()


def run_input(value: Any) -> pb.RunOpInput:
    """runOp's input, read strictly with the contract's rules; anything else is invalid input."""
    return _read(pb.RunOpInput, value)


def run_id(value: Any) -> str:
    """getOpRun's run id (its request's positional field), read the same way."""
    return _read(pb.GetOpRunRequest, {"run_id": value}).run_id


def input_key(request: pb.RunOpInput) -> str:
    """The input's identity: its wire JSON as the codec writes it."""
    return compact(to_wire(request))


def utc_day(ms: int) -> str:
    return datetime.fromtimestamp(ms // 1000, UTC).strftime("%Y-%m-%d")


def run_token_limit(budget: int) -> int:
    """How far a run's attempts may bring the day's use of a token budget of ``budget`` (reserved and used)."""
    return budget * TOKEN_SHARE_PERCENT // 100


# ---- refusals --------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class Facts:
    """What a new run is judged by, at the moment of the decision."""

    maintenance: bool
    processing_paused: bool
    started_today: int  # this UTC day's runs of the op that were not refused
    active: bool  # a run is queued or running
    budget_fits: bool  # the run's share of the day's token budget still holds one summary
    op_paused: bool = False  # pause_processing holds processing


def refusal(request: pb.RunOpInput, facts: Facts, stuck: int | None) -> str | None:
    """Why the run may not start (a refusal code), or None. ``stuck`` is the number of events it would take, None
    before they are read (the one read that leaves the object, made only for a run every other rule lets start)."""
    operation = OPERATION_TABLE.get(request.op)
    if operation is None:
        return "unknown_op"
    if request.target is not None or request.until is not None:
        return "invalid_argument"
    if facts.maintenance:
        return "maintenance"
    if facts.processing_paused:
        return "processing_paused"
    if facts.op_paused:
        return "op_paused"
    if operation.per_utc_day is not None and facts.started_today >= operation.per_utc_day:
        return "daily_cap"
    if facts.active:
        return "busy"
    if not facts.budget_fits:
        return "llm_budget_exhausted"
    if stuck == 0:
        return "nothing_stuck"
    return None


def pause_refusal(request: pb.RunOpInput, *, maintenance: bool, now_ms: int) -> str | None:
    """Why a pause_processing run may not start (a refusal code), or None. An until at or before ``now_ms`` ends the
    hold."""
    if request.target is not None or request.until is None:
        return "invalid_argument"
    if until_ms(request) > now_ms + PAUSE_MAX_HOURS * HOUR_MS:
        return "until_too_far"
    if maintenance:
        return "maintenance"
    return None


def until_ms(request: pb.RunOpInput) -> int:
    """The run's until, epoch ms (the codec has checked its format)."""
    assert request.until is not None
    return parse_timestamp_ms(request.until)


def effect_until_ms(op: str, outcome: str | None, key: str, started_ms: int) -> int | None:
    """A succeeded pause_processing run's end of its hold: its until when after the run started, None for an end run
    (and for every other run). A later run that replaced or ended the hold leaves this as the run set it: the hold in
    force is the latest run's."""
    if op != PAUSE_PROCESSING or outcome != SUCCEEDED:
        return None
    until = json.loads(key).get("until")
    if not isinstance(until, str):
        return None
    ms = parse_timestamp_ms(until)
    return ms if ms > started_ms else None


def retryable(state: str, code: str, *, canary: bool) -> bool:
    """Whether an event still is one a run may retry (the STUCK query's rule, read again when its turn comes)."""
    return not canary and state == EventState.FAILED_SUMMARY and code in MODEL_FAILURE_CODES


# ---- a run's work ----------------------------------------------------------------------


@dataclass(slots=True)
class Work:
    """An accepted run's progress, kept with its ledger row. ``unpriced`` counts the attempts whose cost is unknown
    (``spent`` leaves them out). ``current`` is the event whose attempt began (its ledger version then in
    ``current_version``) and ``charged`` whether that attempt's cost is already in ``spent``: a step that finds
    ``current`` set knows the attempt before it was lost midway. ``started``: an attempt began, so the run reads
    ``running`` from then on, even after a first attempt lost before its event moved is cleared to be made again."""

    events: list[str] = field(default_factory=list)
    position: int = 0
    completed: int = 0
    failed: int = 0
    skipped: int = 0
    spent: int = 0
    unpriced: int = 0
    current: str | None = None
    current_version: int = 0
    charged: bool = False
    started: bool = False

    def text(self) -> str:
        return json.dumps(asdict(self), separators=(",", ":"))

    @classmethod
    def of(cls, text: str | None) -> "Work":
        stored = json.loads(text or "{}")
        known = {item.name for item in fields(cls)}
        return cls(**{name: value for name, value in stored.items() if name in known})

    def counters(self) -> dict[str, int]:
        return {
            "events": len(self.events),
            "completed": self.completed,
            "failed": self.failed,
            "skipped": self.skipped,
            "spent_microusd": self.spent,
            "cost_unknown_attempts": self.unpriced,
        }

    def begin(self, event_id: str, version: int) -> None:
        self.current, self.current_version, self.charged, self.started = event_id, version, False, True

    def charge(self, cost: int | None) -> None:
        """The attempt's model call returned: its estimate, or None when Model Router reported none."""
        if cost is None:
            self.unpriced += 1
        else:
            self.spent += max(cost, 0)
        self.charged = True

    def end(self, outcome: str) -> None:
        """The current event's turn is over: ``completed``, ``failed`` or ``skipped``."""
        setattr(self, outcome, getattr(self, outcome) + 1)
        self.position += 1
        self.current, self.current_version, self.charged = None, 0, False


def lost(work: Work, state: str | None, version: int | None) -> None:
    """Settle the attempt a step began and never ended (the object was evicted, or a write failed), from the event's
    ledger row as it is now. Its version unchanged: the attempt never moved the event, so it called no model and the
    event takes its turn again. Otherwise the call may have run: an uncharged cost is unknown, and the event counts as
    the ledger left it."""
    if work.current is None:
        return
    if version == work.current_version:
        work.current, work.current_version, work.charged = None, 0, False
        return
    if not work.charged:
        work.unpriced += 1
    work.end("completed" if state == EventState.COMPLETE else "failed" if state is not None else "skipped")


def verdict(work: Work, cap: int) -> tuple[str, str | None] | None:
    """How the run ends now, (``succeeded`` | ``failed``, code), or None while it has an attempt to make."""
    if work.position >= len(work.events):
        return SUCCEEDED, None
    if work.unpriced:
        return FAILED, "cost_unknown"
    if work.spent >= cap:
        return FAILED, "spend_cap"
    return None


def active_state(work: Work) -> str:
    """An unfinished run: queued until its first event's turn (its attempt began, or the event was skipped), then
    running."""
    return QUEUED if work.position == 0 and not work.started else RUNNING


# ---- answers ---------------------------------------------------------------------------


def answer(
    *,
    run_id: str,
    op: str,
    state: str,
    started_ms: int,
    code: str | None = None,
    finished_ms: int | None = None,
    effect_until: int | None = None,
    counters: dict[str, int] | None = None,
) -> dict[str, Any]:
    """OpRun as wire JSON (the codec checks every rule before it leaves); ``effect_until`` epoch ms."""
    return to_wire(
        pb.OpRun(
            run_id=run_id,
            op=op,
            state=state,
            code=code,
            started_at=timestamp_ms(started_ms),
            finished_at=None if finished_ms is None else timestamp_ms(finished_ms),
            effect_until=None if effect_until is None else timestamp_ms(effect_until),
            counters={name: float(value) for name, value in (counters or {}).items()},
        )
    )
