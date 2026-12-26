"""The Router's declared budget as Lean data (`Contracts.BudgetFacts`), appended to Gate.lean on every check.

    budget_facts.py BUDGET_JSON      prints the block

Reads model-router's `budget.json` (the one place a cap changes): the total, each provider's stop and each
caller's cap, in-flight limit, per-call bound and optional Anthropic yield level, in dollars; writes them as
micro-dollars. `cycle` holds the total and when a budget cycle starts: a day of the month (1 to 28), a time and a fixed
UTC offset, a whole hour of UTC together. A cycle under `cycles`, named by the date it starts on, replaces, for that
cycle alone, the total and any provider stop, caller cap or yield level it lists; it is written as a budget of its own,
which the gate holds to its own total. Data only; every rule is in Gate.lean. Nothing it writes is committed, so it
cannot go stale.
"""

import datetime
import json
import math
import re
import sys
from pathlib import Path

# The providers whose spend the Router limits (budget.ts SpendProvider).
PROVIDERS = ("anthropic", "openai", "gemini")
CALLER_KEYS = {"cap_usd", "inflight", "per_call_usd", "yield_anthropic_usd"}
START_KEYS = {"total_usd", "day", "time", "utc_offset"}
CLOCK = r"([01]\d|2[0-3]):([0-5]\d)"
# What one cycle may set again: the total, provider stops, and callers' caps and yield levels.
CYCLE_KEYS = {"total_usd", "providers", "callers"}
CYCLE_CALLER_KEYS = {"cap_usd", "yield_anthropic_usd"}


class FactsError(Exception):
    pass


def micro(value: object, where: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
        raise FactsError(f"{where}: a non-negative number of dollars")
    amount = round(value * 1_000_000)
    if not math.isclose(amount, value * 1_000_000, abs_tol=1e-6):
        raise FactsError(f"{where}: finer than a micro-dollar")
    return amount


def lean_string(value: str) -> str:
    if not value.isascii() or any(ch in value for ch in '"\\\n'):
        raise FactsError(f"not a plain identifier: {value!r}")
    return f'"{value}"'


def caller_fact(name: str, caller: dict) -> str:
    unknown = sorted(set(caller) - CALLER_KEYS)
    if unknown:
        raise FactsError(f"{name}: unknown keys {unknown}")
    inflight = caller.get("inflight")
    if isinstance(inflight, bool) or not isinstance(inflight, int) or inflight < 0:
        raise FactsError(f"{name}.inflight: a non-negative whole number")
    cap = micro(caller.get("cap_usd"), f"{name}.cap_usd")
    per_call = micro(caller.get("per_call_usd"), f"{name}.per_call_usd")
    yield_at = caller.get("yield_anthropic_usd")
    yields = "none" if yield_at is None else f"some {micro(yield_at, f'{name}.yield_anthropic_usd')}"
    return (
        f"{{ name := {lean_string(name)}, cap := {cap}, inflight := {inflight}, perCall := {per_call}, "
        f"yieldAnthropic := {yields} }}"
    )


def check_start(cycle: object) -> None:
    """Refuses a start no cycle can have. It adds no Lean fact: the bounds hold for whichever cycle spend counts in."""
    if not isinstance(cycle, dict) or set(cycle) != START_KEYS:
        raise FactsError(f"cycle: exactly {sorted(START_KEYS)}")
    day, time, offset = cycle["day"], cycle["time"], cycle["utc_offset"]
    if isinstance(day, bool) or not isinstance(day, int) or not 1 <= day <= 28:
        raise FactsError("cycle.day: a day that every month has, 1 to 28")
    at = re.fullmatch(CLOCK, time) if isinstance(time, str) else None
    ahead = re.fullmatch("[+-]" + CLOCK, offset) if isinstance(offset, str) else None
    if at is None or ahead is None:
        raise FactsError("cycle: time as HH:MM and utc_offset as +HH:MM or -HH:MM")
    if (int(at[2]) - int(offset[0] + ahead[2])) % 60 != 0:
        raise FactsError("cycle: starts on a whole hour of UTC")


def cycle_budget(budget: dict, name: str, own: object) -> dict:
    """The base budget with what the cycle that starts on `name` sets again: a whole budget for that cycle."""
    try:
        date = datetime.date.fromisoformat(name)
        starts = date.isoformat() == name and date.day == budget["cycle"]["day"]
    except ValueError:
        starts = False
    if not isinstance(own, dict) or not starts:
        raise FactsError(f"cycles.{name}: a YYYY-MM-DD on which a cycle starts, with total_usd and what it sets again")
    unknown = sorted(set(own) - CYCLE_KEYS)
    if unknown or "total_usd" not in own:
        raise FactsError(f"cycles.{name}: total_usd, and only providers and callers besides ({unknown})")
    providers = dict(budget["providers"])
    for provider, amount in (own.get("providers") or {}).items():
        if provider not in PROVIDERS:
            raise FactsError(f"cycles.{name}.providers: unknown provider {provider}")
        providers[provider] = amount
    callers = {app: dict(caller) for app, caller in budget["callers"].items()}
    for app, caller in (own.get("callers") or {}).items():
        if app not in callers or not isinstance(caller, dict) or set(caller) - CYCLE_CALLER_KEYS:
            raise FactsError(f"cycles.{name}.callers.{app}: a declared caller's cap_usd or yield_anthropic_usd")
        callers[app].update(caller)
    return {"total_usd": own["total_usd"], "providers": providers, "callers": callers}


def config_fact(label: str, budget: dict) -> str:
    total = micro(budget["total_usd"], f"{label}.total_usd")
    stops = [f'{{ provider := "{name}", amount := {micro(budget["providers"][name], name)} }}' for name in PROVIDERS]
    callers = [caller_fact(name, caller) for name, caller in budget["callers"].items()]
    return (
        f"{{ label := {lean_string(label)}, total := {total},\n    stops := [\n      "
        + ",\n      ".join(stops)
        + "\n    ],\n    callers := [\n      "
        + ",\n      ".join(callers)
        + "\n    ] }"
    )


def facts_source(path: Path) -> str:
    budget = json.loads(path.read_text())
    if not {"cycle", "providers", "callers"} <= set(budget) <= {"cycle", "providers", "callers", "cycles"}:
        raise FactsError("budget.json holds exactly cycle, providers and callers, and optionally cycles")
    check_start(budget["cycle"])
    if sorted(budget["providers"]) != sorted(PROVIDERS):
        raise FactsError(f"providers must be exactly {PROVIDERS}")
    if not budget["callers"]:
        raise FactsError("budget.json names no caller")
    base = {"total_usd": budget["cycle"]["total_usd"], "providers": budget["providers"], "callers": budget["callers"]}
    cycles = budget.get("cycles") or {}
    configs = [config_fact("base", base)] + [
        config_fact(name, cycle_budget(budget, name, own)) for name, own in sorted(cycles.items())
    ]
    return "\n".join(
        [
            "",
            "/-! Generated by facts.py from the Router's budget.json on every check; never committed. -/",
            "namespace Contracts.BudgetFacts",
            "open Contracts.BudgetGate",
            "",
            "def configs : List Config := [\n  " + ",\n  ".join(configs) + "\n]",
            "",
            "end Contracts.BudgetFacts",
            "",
        ]
    )


def main() -> int:
    try:
        sys.stdout.write(facts_source(Path(sys.argv[1])))
    except FactsError as error:
        print(f"budget_facts.py: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
