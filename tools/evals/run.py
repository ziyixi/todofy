#!/usr/bin/env python3
"""Exams for the applications' model calls: python3 tools/evals/run.py <feature>. README.md beside this has the recipes.

Without --by it only says how many questions there are and what a sitting would cost. Nothing here runs in CI or on a
schedule, and only --by api --yes spends money.
"""

import argparse
import json
import subprocess
import sys
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from exams import SPLITS, Exam, ExamError, ask, load
from scoring import SCORERS, luck, margin, verdict
from sitting import Sitting, answer_all

ROOT = Path(__file__).resolve().parents[2]
SETS = ROOT / "private" / "evals" / "sets"
# The Router's price list is the only one; --price stands in where Node cannot read it.
PRICES = ROOT / "model-router" / "worker" / "src" / "providers" / "pricing.ts"
PRICE_OF = (
    "const [path, model, inputTokens, outputTokens] = process.argv.slice(1);"
    "const { estimateCostMicrousd } = await import(path);"
    "const usage = { available: true, inputTokens: +inputTokens, outputTokens: +outputTokens,"
    " cachedInputTokens: 0, cacheWriteTokens: 0 };"
    "console.log(estimateCostMicrousd(model, usage) ?? 'unknown');"
)


def tokens(text: str) -> int:
    """A rough count, on the high side: Chinese characters weigh about one token, other text four characters."""
    wide = sum(character > "\u2e7f" for character in text)
    return int(wide * 1.1 + (len(text) - wide) / 3.5) + 1


def dollars(model: str, given: list[tuple[int, int]]) -> float | None:
    """The list price of these (input, output) token counts, or None when the Router has no price for the model."""
    total = 0.0
    for asked, answered in given:
        command = ["node", "--input-type=module", "-e", PRICE_OF, str(PRICES), model, str(asked), str(answered)]
        try:
            done = subprocess.run(command, capture_output=True, text=True, timeout=30, check=False)
        except (OSError, subprocess.TimeoutExpired):
            return None
        if done.returncode != 0 or not done.stdout.strip().isdigit():
            return None
        total += int(done.stdout) / 1e6
    return total


def estimate(exam: Exam, model: str, requests: list[dict[str, Any]]) -> float | None:
    """What the paid API would charge for these requests. Requests of a set are alike, so the average one is priced."""
    asked = sum(tokens(one["system"] + one["user"] + json.dumps(one.get("schema"))) for one in requests)
    answered = exam.settings["output_tokens"] * sum(len(one["items"]) for one in requests)
    one = dollars(model, [(asked // len(requests) + 1, answered // len(requests) + 1)])
    return None if one is None else one * len(requests)


def result(exam: Exam, sitting: Sitting, by: str) -> dict[str, Any]:
    """Scores a sitting: the scorecard, every question's verdict and the mistakes."""
    plan = sitting.plan
    if plan["items_sha256"] != exam.digest("items.jsonl"):
        raise ExamError("the questions changed since these requests were made; start a new sitting")
    replies = sitting.replies()
    asked = [name for one in replies for name in one["items"]]
    read = {
        "do": "parse",
        "model": plan["model"],
        "requests": [one for one in replies if one["text"] is not None],
        "inputs": {name: exam.items[name]["input"] for name in asked},
    }
    answers = ask(exam, read, ROOT)["answers"]
    key = {name: exam.key[name] for name in asked if not exam.key[name].get("unsure")}
    score = SCORERS[exam.settings["scorer"]](answers, key, exam.settings.get("options", {}))
    short = verdict(score.metrics, exam.settings["pass"])
    card = {
        "feature": exam.feature,
        "prompt_sha256": plan["prompt_sha256"],
        "model": plan["model"],
        "effort": plan["effort"],
        "passed": not short and not sitting.waiting() and plan["split"] != "dev" and not plan["limit"],
        "date": datetime.now(UTC).date().isoformat(),
        "split": plan["split"],
        "transport": by,
        "set_sha256": exam.digest(),
        "questions": len(key),
        "unsure": len(asked) - len(key),
        "metrics": score.metrics,
        "margin": margin(score.metrics["score"], len(key)),
        "cost_usd": round(sitting.cost(), 4),
    }
    silent = [name for name in key if name not in answers]
    return {"card": card, "short": short, "right": score.right, "silent": silent, "mistakes": score.mistakes}


def show(outcome: dict[str, Any], split: str) -> None:
    """Prints a result. The mistakes of held-back questions stay in the file: whoever reads them while changing the
    prompt has used the questions up."""
    card = outcome["card"]
    print(f"{card['feature']}  {card['model']} {card['effort']}  {card['split']}, {card['questions']} questions")
    score = f"{card['metrics']['score']:.1%} ± {card['margin']:.1%}"
    print(f"  score {score}, not scored {card['unsure']}, ${card['cost_usd']:.2f}")
    print("  " + "  ".join(f"{name} {value}" for name, value in card["metrics"].items() if name != "score"))
    if split == "dev":
        for name, why in outcome["mistakes"].items():
            print(f"  {name}: {why}")
        print("  dev questions are for changing the prompt; only hold or all can pass")
    for reason in outcome["short"]:
        print(f"  below the line: {reason}")
    print("  PASSED" if card["passed"] else "  NOT PASSED")


def record(path: Path, card: dict[str, Any]) -> None:
    """Puts a scorecard in a list of them, in place of the one for the same feature, model and effort."""
    cards = json.loads(path.read_text(encoding="utf-8")) if path.exists() else []
    same = ("feature", "model", "effort")
    kept = [old for old in cards if any(old[name] != card[name] for name in same)]
    whole = sorted([*kept, card], key=lambda one: [str(one[name]) for name in same])
    path.write_text(json.dumps(whole, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"  wrote {path}")


def finish(exam: Exam, sitting: Sitting, by: str, scorecard: Path | None) -> int:
    """Scores, stores, prints; 0 only for a pass or a dev run."""
    waiting = sitting.waiting()
    if waiting:
        whole = len(sitting.plan["requests"])
        print(f"{len(waiting)} of {whole} requests have no reply yet in {sitting.directory}/replies")
        return 1
    outcome = result(exam, sitting, by)
    (sitting.directory / "result.json").write_text(json.dumps(outcome, ensure_ascii=False, indent=1), encoding="utf-8")
    show(outcome, sitting.plan["split"])
    if scorecard:
        record(scorecard, outcome["card"])
    return 0 if outcome["card"]["passed"] or sitting.plan["split"] == "dev" else 1


def sit(options: argparse.Namespace) -> int:
    """Prepares a sitting, says what it costs, and answers it when asked to."""
    exam = load(options.sets / options.feature)
    chosen = exam.chosen(options.split)[: options.limit or None]
    replace = {name: Path(path).read_text(encoding="utf-8") for name, path in options.replace}
    wanted = {"do": "build", "items": [exam.items[name] for name in chosen], "replace": replace}
    built = ask(exam, wanted | {"model": options.model or exam.settings.get("model")}, ROOT)
    model, effort = (getattr(options, name) or built.get(name) or exam.settings[name] for name in ("model", "effort"))
    price = estimate(exam, model, built["requests"])
    money = "unknown price" if price is None else f"about ${price:.2f}"
    size = f"{len(chosen)} {options.split} questions in {len(built['requests'])} requests"
    print(f"{exam.feature}: {size}, {model} {effort}")
    print(f"  paid API {money}; subscription $0; pass line {json.dumps(exam.settings['pass'])}")
    if not options.by:
        return 0
    if options.by == "api" and not (options.yes and price is not None):
        raise ExamError("--by api spends money: read the estimate, then add --yes (a model without a price is refused)")
    plan = {"feature": exam.feature, "split": options.split, "limit": options.limit, "model": model, "effort": effort}
    plan |= {"prompt_sha256": built["prompt_sha256"], "items_sha256": exam.digest("items.jsonl")}
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%S")
    directory = (options.dir or Path.home() / ".cache" / "todofy-evals" / f"{exam.feature}-{stamp}").resolve()
    if directory.is_relative_to(ROOT) or directory.is_relative_to(options.sets.resolve()):
        raise ExamError("a sitting holds the questions' text: choose a --dir outside the repositories")
    sitting = Sitting(directory)
    sitting.create(plan, built["requests"])
    print(f"  sitting {directory}")
    if options.by != "hand":
        answer_all(sitting, options.by, 1.5 * (price or 0), lambda text: print(f"  {text}", flush=True))
    return finish(exam, sitting, options.by, options.scorecard)


def score(options: argparse.Namespace) -> int:
    """Scores a sitting someone else answered."""
    sitting = Sitting(options.dir)
    plan = sitting.open()
    return finish(load(options.sets / plan["feature"]), sitting, options.by, options.scorecard)


def compare(options: argparse.Namespace) -> int:
    """Says whether the second result is better than the first, question by question. A question one of them did not
    answer is left out: a lost reply takes its whole batch along, which says nothing about how well the model judges."""
    both = (options.first, options.second)
    first, second = (json.loads((one / "result.json").read_text(encoding="utf-8")) for one in both)
    if first["card"]["set_sha256"] != second["card"]["set_sha256"]:
        raise ExamError("the two sittings used different versions of the set")
    silent = {*first["silent"], *second["silent"]}
    rights = ({name: good for name, good in one["right"].items() if name not in silent} for one in (first, second))
    lost, won, chance = luck(*rights)
    print(f"first  {first['card']['metrics']['score']:.1%}  {first['card']['model']} {first['card']['effort']}")
    print(f"second {second['card']['metrics']['score']:.1%}  {second['card']['model']} {second['card']['effort']}")
    better = "no clear difference" if chance > 0.05 else "the second is better" if won > lost else "the second is worse"
    print(f"only the first right {lost}, only the second right {won}: {better} (chance {chance:.2f})")
    if silent:
        print(f"{len(silent)} questions left out: one of them did not answer")
    return 0


def options_of(arguments: list[str]) -> argparse.Namespace:
    """The command line: a feature name, or list, score or compare."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    shared = argparse.ArgumentParser(add_help=False)
    shared.add_argument("--sets", type=Path, default=SETS, help="the sets (default: private/evals/sets)")
    shared.add_argument("--scorecard", type=Path, help="the list of scorecards to update")
    commands.add_parser("list", parents=[shared], help="the exams there are")
    one = commands.add_parser("sit", parents=[shared], help="sit an exam; `sit` may be left out")
    one.add_argument("feature")
    one.add_argument("--split", choices=SPLITS, default="hold", help="hold judges (default), dev is for changes")
    one.add_argument("--model")
    one.add_argument("--effort")
    one.add_argument("--replace", nargs=2, action="append", default=[], metavar=("PART", "FILE"), help="another text")
    one.add_argument("--limit", type=int, default=0, help="only the first N questions (never a pass)")
    one.add_argument("--by", choices=("claude", "api", "hand"), help="subscription, paid API, or others")
    one.add_argument("--yes", action="store_true", help="spend what the estimate says")
    one.add_argument("--dir", type=Path, help="where the sitting lives; the same one again goes on where it stopped")
    done = commands.add_parser("score", parents=[shared], help="score a sitting answered by hand")
    done.add_argument("dir", type=Path)
    done.add_argument("--by", default="hand", help="who answered, for the scorecard")
    pair = commands.add_parser("compare", help="is the second sitting better than the first")
    pair.add_argument("first", type=Path)
    pair.add_argument("second", type=Path)
    known = {"list", "sit", "score", "compare", "-h", "--help"}
    return parser.parse_args(["sit", *arguments] if arguments and arguments[0] not in known else arguments)


def main(arguments: list[str]) -> int:
    options = options_of(arguments)
    try:
        if options.command == "list":
            for path in sorted(options.sets.glob("*/exam.toml")):
                exam = load(path.parent)
                held, unsure = len(exam.chosen("hold")), sum(bool(one.get("unsure")) for one in exam.key.values())
                print(f"{exam.feature}: {len(exam.items)} questions, {held} held back, {unsure} not scored")
            return 0
        return {"sit": sit, "score": score, "compare": compare}[options.command](options)
    except ExamError as error:
        print(f"evals: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
