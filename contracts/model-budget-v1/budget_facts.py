"""The Router's declared budget as Lean data (`Contracts.BudgetFacts`), appended to Gate.lean on every check.

    budget_facts.py BUDGET_JSON      prints the block

Reads model-router's `budget.json` (the one place a cap changes): the total, each provider's monthly stop and each
caller's cap, in-flight limit, per-call bound and optional Anthropic yield level, in dollars; writes them as
micro-dollars. A UTC month under `months` (YYYY-MM) replaces, for that month alone, the total and any provider stop,
caller cap or yield level it lists; it is written as a budget of its own, which the gate holds to its own total. Data
only; every rule is in Gate.lean. Nothing it writes is committed, so it cannot go stale.
"""

import json
import math
import re
import sys
from pathlib import Path

# The providers whose spend the Router limits (budget.ts SpendProvider).
PROVIDERS = ("anthropic", "openai", "gemini")
CALLER_KEYS = {"cap_usd", "inflight", "per_call_usd", "yield_anthropic_usd", "counted_from"}
# counted_from (an RFC 3339 UTC instant) only moves where the caller's spend starts counting in that month, so the
# bound the gate proves holds for the spend counted from it; it adds no Lean fact.
COUNTED_FROM = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
MONTH = re.compile(r"\d{4}-(0[1-9]|1[0-2])")
# What one month may set again: the total, provider stops, and callers' caps and yield levels.
MONTH_KEYS = {"total_usd", "providers", "callers"}
MONTH_CALLER_KEYS = {"cap_usd", "yield_anthropic_usd"}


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
    counted_from = caller.get("counted_from")
    if counted_from is not None and (not isinstance(counted_from, str) or not COUNTED_FROM.fullmatch(counted_from)):
        raise FactsError(f"{name}.counted_from: an RFC 3339 UTC instant such as 2026-12-11T13:21:00Z")
    yield_at = caller.get("yield_anthropic_usd")
    yields = "none" if yield_at is None else f"some {micro(yield_at, f'{name}.yield_anthropic_usd')}"
    return (
        f"{{ name := {lean_string(name)}, cap := {cap}, inflight := {inflight}, perCall := {per_call}, "
        f"yieldAnthropic := {yields} }}"
    )


def month_budget(budget: dict, month: str, own: object) -> dict:
    """The base budget with what `month` sets again: a whole budget for that month."""
    if not isinstance(own, dict) or not MONTH.fullmatch(month):
        raise FactsError(f"months.{month}: a YYYY-MM month holding total_usd and what it sets again")
    unknown = sorted(set(own) - MONTH_KEYS)
    if unknown or "total_usd" not in own:
        raise FactsError(f"months.{month}: total_usd, and only providers and callers besides ({unknown})")
    providers = dict(budget["providers"])
    for name, amount in (own.get("providers") or {}).items():
        if name not in PROVIDERS:
            raise FactsError(f"months.{month}.providers: unknown provider {name}")
        providers[name] = amount
    callers = {name: dict(caller) for name, caller in budget["callers"].items()}
    for name, caller in (own.get("callers") or {}).items():
        if name not in callers or not isinstance(caller, dict) or set(caller) - MONTH_CALLER_KEYS:
            raise FactsError(f"months.{month}.callers.{name}: a declared caller's cap_usd or yield_anthropic_usd")
        callers[name].update(caller)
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
    if not {"total_usd", "providers", "callers"} <= set(budget) <= {"total_usd", "providers", "callers", "months"}:
        raise FactsError("budget.json holds exactly total_usd, providers and callers, and optionally months")
    if sorted(budget["providers"]) != sorted(PROVIDERS):
        raise FactsError(f"providers must be exactly {PROVIDERS}")
    if not budget["callers"]:
        raise FactsError("budget.json names no caller")
    months = budget.get("months") or {}
    configs = [config_fact("base", budget)] + [
        config_fact(month, month_budget(budget, month, own)) for month, own in sorted(months.items())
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
