"""Scorers: plain rules that compare a model's answers with the key. No model judges another here, so the same answers
always get the same score. Every metric is a share, so a pass line holds for any number of questions."""

import math
from collections import Counter, defaultdict
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

Key = Mapping[str, dict[str, Any]]
Answers = Mapping[str, Any]
Options = Mapping[str, Any]


@dataclass(frozen=True)
class Score:
    """What one exam came to. right holds a verdict for every scored question; metrics are what a pass line may name."""

    right: dict[str, bool]
    metrics: dict[str, float]
    mistakes: dict[str, str]


def share(part: float, whole: float) -> float:
    """A share rounded for a file, 0 of nothing being 0."""
    return round(part / whole, 4) if whole else 0.0


def choice(answers: Answers, key: Key, options: Options) -> Score:
    """One label a question. The key holds the best label ("answer") and every defensible one ("accept").

    Metrics: score (an accepted label), exact (the best one), recall.<label> (questions whose best label it is and that
    got an accepted one), balanced (the mean of those, so a rare label weighs as much as a common one), severe (the
    share of answers listed in options.severe as [best label, given label]) and unanswered.
    """
    severe = {tuple(pair) for pair in options.get("severe", [])}
    right: dict[str, bool] = {}
    mistakes: dict[str, str] = {}
    by_label: dict[str, list[bool]] = defaultdict(list)
    counts: Counter[str] = Counter()
    for name, want in key.items():
        got = answers.get(name)
        right[name] = got in want["accept"]
        by_label[want["answer"]].append(right[name])
        counts["exact"] += got == want["answer"]
        counts["unanswered"] += got is None
        if not right[name]:
            counts["severe"] += (want["answer"], got) in severe
            mistakes[name] = f"{want['answer']} -> {got or 'no answer'}: {want.get('why', '')}"
    recalls = {f"recall.{label}": share(sum(found), len(found)) for label, found in sorted(by_label.items())}
    metrics = {
        "score": share(sum(right.values()), len(right)),
        "exact": share(counts["exact"], len(key)),
        "balanced": share(sum(recalls.values()), len(recalls)),
        "severe": share(counts["severe"], len(key)),
        "unanswered": share(counts["unanswered"], len(key)),
    }
    return Score(right, metrics | recalls, mistakes)


def picks(answers: Answers, key: Key, options: Options) -> Score:
    """A shortlist from a numbered list. The answer is a list of picks, each a list of the numbers it covers; the key
    groups the numbers by event: "must" (missing it is a mistake), "ok" (either way is fine), "unsure_numbers" (as if
    they were not in the list); any other number is a mistake to list, and so is a pick that names no number.

    Metrics: score (found must events and good picks over all must events and picks), found (must events listed), clean
    (picks that name nothing wrong), repeated (picks of an event already listed) and unanswered. A question is right
    when it misses nothing, lists nothing wrong and repeats nothing.
    """
    del options
    right: dict[str, bool] = {}
    mistakes: dict[str, str] = {}
    total: Counter[str] = Counter()
    for name, want in key.items():
        got = answers.get(name)
        total["unanswered"] += got is None
        unsure = set(want.get("unsure_numbers", []))
        listed = [set(pick) - unsure for pick in got or [] if not pick or set(pick) - unsure]
        events = [set(event) for event in [*want["must"], *want["ok"]]]
        known = set().union(*events)
        missed = [sorted(event) for event in want["must"] if not any(set(event) & pick for pick in listed)]
        wrong = [sorted(pick) for pick in listed if not pick & known]
        repeated = sum(max(0, sum(bool(event & pick) for pick in listed) - 1) for event in events)
        total["must"] += len(want["must"])
        total["missed"] += len(missed)
        total["listed"] += len(listed)
        total["wrong"] += len(wrong)
        total["repeated"] += repeated
        right[name] = got is not None and not missed and not wrong and not repeated
        if not right[name]:
            mistakes[name] = f"missed {missed}, wrong {wrong}, repeated {repeated}"
    good = total["must"] - total["missed"] + total["listed"] - total["wrong"]
    metrics = {
        "score": share(good, total["must"] + total["listed"]),
        "found": share(total["must"] - total["missed"], total["must"]),
        "clean": share(total["listed"] - total["wrong"], total["listed"]),
        "repeated": share(total["repeated"], total["listed"]),
        "unanswered": share(total["unanswered"], len(key)),
    }
    return Score(right, metrics, mistakes)


def _said(text: str, wordings: list[str]) -> bool:
    folded = text.casefold()
    return any(wording.casefold() in folded for wording in wordings)


def facts(answers: Answers, key: Key, options: Options) -> Score:
    """A short text. The answer is {"text", "action"}; the key lists the facts it has to say, each with the wordings
    that prove it ("any"), the wordings only a wrong text has ("avoid"), and whether there is something to do
    ("action": true, false or null when readers disagreed).

    Metrics: score (texts with every fact, the right action and nothing wrong), facts (facts said), hidden (texts that
    say nothing is to be done where something is), quiet (texts that say so where it is true), wrong (texts with a
    wording to avoid), long (texts past options.max_chars) and unanswered.
    """
    limit = options.get("max_chars", math.inf)
    right: dict[str, bool] = {}
    mistakes: dict[str, str] = {}
    total: Counter[str] = Counter()
    for name, want in key.items():
        got = answers.get(name)
        total["facts"] += len(want["facts"])
        total["todo"] += want["action"] is True
        total["calm"] += want["action"] is False
        if got is None:
            total["unanswered"] += 1
            right[name], mistakes[name] = False, "no answer"
            continue
        missing = [fact["what"] for fact in want["facts"] if not _said(got["text"], fact["any"])]
        wrong = [fact["what"] for fact in want.get("avoid", []) if _said(got["text"], fact["any"])]
        action = want["action"] is None or got["action"] == want["action"]
        too_long = len(got["text"]) > limit
        total["said"] += len(want["facts"]) - len(missing)
        total["hidden"] += want["action"] is True and not action
        total["quiet"] += want["action"] is False and action
        total["wrong"] += bool(wrong)
        total["long"] += too_long
        right[name] = not missing and not wrong and action and not too_long
        if not right[name]:
            flag = "" if action else f", something to do: {want['action']}"
            mistakes[name] = f"missing {missing}, wrong {wrong}{flag}{', too long' if too_long else ''}"
    metrics = {
        "score": share(sum(right.values()), len(right)),
        "facts": share(total["said"], total["facts"]),
        "hidden": share(total["hidden"], total["todo"]),
        "quiet": share(total["quiet"], total["calm"]),
        "wrong": share(total["wrong"], len(key)),
        "long": share(total["long"], len(key)),
        "unanswered": share(total["unanswered"], len(key)),
    }
    return Score(right, metrics, mistakes)


def _agrees(record: dict[str, Any], fields: dict[str, list[Any]]) -> bool:
    return all(record.get(name) in accepted for name, accepted in fields.items())


def records(answers: Answers, key: Key, options: Options) -> Score:
    """Facts extracted from a document. The answer is {"records": [{field: value}], "refused": how many the application
    threw away}; the key lists the records the document holds, each with the values accepted in the fields that make it
    that record ("same"), those accepted in fields that only describe it ("noted"), "must" (leaving it out is a mistake)
    and "what", its name for a reader.

    Metrics: those of picks (a listed record that is none of the key's is wrong), refused (of all the model listed)
    and noted.<field> (listed records whose description is right too).
    """
    numbered: dict[str, list[list[int]]] = {}
    refused = listed = 0
    noted: dict[str, list[bool]] = defaultdict(list)
    for name, answer in answers.items():
        held = key[name]["records"] if name in key else []
        numbered[name] = []
        for record in answer["records"] if name in key else []:
            same = [number for number, one in enumerate(held) if _agrees(record, one["same"])]
            numbered[name].append(same)
            fields = {field for number in same for field in held[number]["noted"]}
            for field in fields:
                noted[field].append(any(record.get(field) in held[number]["noted"].get(field, []) for number in same))
        refused += answer["refused"] if name in key else 0
        listed += len(numbered[name])
    events: dict[str, dict[str, Any]] = {name: {"must": [], "ok": []} for name in key}
    for name, want in key.items():
        for number, one in enumerate(want["records"]):
            events[name]["must" if one["must"] else "ok"].append([number])
    score = picks(numbered, events, options)
    # The numbers picks speaks in mean nothing to a reader: say which records.
    for name in score.mistakes:
        found = {number for pick in numbered.get(name, []) for number in pick}
        missed = [one["what"] for number, one in enumerate(key[name]["records"]) if one["must"] and number not in found]
        listed_here = answers[name]["records"] if name in answers else []
        wrong = [record for record, same in zip(listed_here, numbered.get(name, []), strict=True) if not same]
        score.mistakes[name] = f"missed {missed}, wrong {wrong}"
    more = {f"noted.{field}": share(sum(good), len(good)) for field, good in sorted(noted.items())}
    return Score(score.right, score.metrics | {"refused": share(refused, refused + listed)} | more, score.mistakes)


SCORERS: dict[str, Callable[[Answers, Key, Options], Score]] = {
    "choice": choice,
    "picks": picks,
    "facts": facts,
    "records": records,
}


def verdict(metrics: Mapping[str, float], line: Mapping[str, Mapping[str, float]]) -> list[str]:
    """What keeps these metrics below the pass line ([pass.least] and [pass.most] of exam.toml); empty is a pass. A
    metric the run does not have counts as missed, so a misspelt name never passes."""
    least, most = line.get("least", {}), line.get("most", {})
    short = [f"{name} {metrics.get(name)} < {floor}" for name, floor in least.items() if metrics.get(name, -1) < floor]
    over = [f"{name} {metrics.get(name)} > {top}" for name, top in most.items() if metrics.get(name, math.inf) > top]
    return short + over


def margin(value: float, count: int) -> float:
    """Half the 95% interval of a share over count questions (Wilson): how much of a difference is only luck."""
    if not count:
        return 1.0
    z = 1.96
    return round(z * math.sqrt(value * (1 - value) / count + z * z / (4 * count * count)) / (1 + z * z / count), 4)


def luck(first: Mapping[str, bool], second: Mapping[str, bool]) -> tuple[int, int, float]:
    """Compares two runs of the same questions: how many only the first got right, how many only the second, and how
    likely a gap that large is when neither is better (exact sign test)."""
    both = first.keys() & second.keys()
    only_first = sum(first[name] and not second[name] for name in both)
    only_second = sum(second[name] and not first[name] for name in both)
    differ = only_first + only_second
    tail = sum(math.comb(differ, k) for k in range(max(only_first, only_second), differ + 1))
    return only_first, only_second, min(1.0, 2 * tail / 2**differ)
