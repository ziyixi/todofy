"""python3 -m unittest discover -s tools/evals: the runner and the scorers, on made-up questions and programs."""

import contextlib
import io
import json
import os
import shutil
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import adapter
import run
import scoring
import sitting
from exams import ExamError, load

if "BAZEL_NODE" in os.environ:
    os.environ["PATH"] = f"{Path(os.environ['BAZEL_NODE']).resolve().parent}:{os.environ['PATH']}"

SAMPLES = Path(__file__).resolve().parent / "testdata"
GOOD = {"b1": "today", "b2": "never", "b3": "never", "b4": "never"}


class Scoring(unittest.TestCase):
    def test_choice_counts_accepted_exact_and_severe(self):
        key = {
            "1": {"answer": "P1", "accept": ["P1"], "why": "due today"},
            "2": {"answer": "P4", "accept": ["P3", "P4"]},
            "3": {"answer": "P4", "accept": ["P4"]},
            "4": {"answer": "P1", "accept": ["P1"]},
        }
        got = scoring.choice({"1": "P4", "2": "P3", "3": "P4"}, key, {"severe": [["P1", "P4"]]})
        self.assertEqual(got.right, {"1": False, "2": True, "3": True, "4": False})
        want = {"score": 0.5, "exact": 0.25, "balanced": 0.5, "severe": 0.25, "unanswered": 0.25}
        self.assertEqual(got.metrics, want | {"recall.P1": 0.0, "recall.P4": 1.0})
        self.assertEqual(got.mistakes, {"1": "P1 -> P4: due today", "4": "P1 -> no answer: "})

    def test_picks_group_numbers_by_event(self):
        key = {
            "d1": {"must": [[1, 5], [2]], "ok": [[3]], "unsure_numbers": [4]},
            "d2": {"must": [[1]], "ok": []},
            "d3": {"must": [], "ok": []},
        }
        # d1: one event listed as two picks, one missed, one not scored; d2: a wrong pick beside the right one.
        got = scoring.picks({"d1": [[1], [5], [4]], "d2": [[1], [7]], "d3": []}, key, {})
        self.assertEqual(got.right, {"d1": False, "d2": False, "d3": True})
        want = {"score": round(5 / 7, 4), "found": round(2 / 3, 4), "clean": 0.75, "repeated": 0.25, "unanswered": 0}
        self.assertEqual(got.metrics, want)
        self.assertEqual(got.mistakes["d1"], "missed [[2]], wrong [], repeated 1")

    def test_facts_need_every_fact_the_action_and_nothing_wrong(self):
        fact = {"what": "the amount", "any": ["51.25", "51 dollars"]}
        paid = {"what": "says it is unpaid", "any": ["please pay"]}
        key = {
            "1": {"facts": [fact], "avoid": [paid], "action": False},
            "2": {"facts": [fact], "avoid": [paid], "action": True},
            "3": {"facts": [fact], "action": None},
            "4": {"facts": [fact], "action": None},
        }
        answers = {
            "1": {"text": "Paid 51.25", "action": False},
            "2": {"text": "Please pay 51.25", "action": False},
            "3": {"text": "Paid something", "action": True},
        }
        got = scoring.facts(answers, key, {"max_chars": 40})
        self.assertEqual(got.right, {"1": True, "2": False, "3": False, "4": False})
        want = {"score": 0.25, "facts": 0.5, "hidden": 1.0, "quiet": 1.0, "wrong": 0.25, "long": 0, "unanswered": 0.25}
        self.assertEqual(got.metrics, want)

    def test_records_are_found_by_the_fields_that_make_them(self):
        revenue = {"must": True, "what": "sales", "same": {"unit": ["usd"], "value": ["5"]}}
        revenue |= {"noted": {"basis": ["gaap"]}}
        tax = {"must": False, "what": "tax rate", "same": {"unit": ["percent"], "value": ["21"]}, "noted": {}}
        key = {"d1": {"records": [revenue, tax]}, "d2": {"records": [revenue]}, "d3": {"records": []}}
        good, other = {"unit": "usd", "value": "5", "basis": "gaap"}, {"unit": "usd", "value": "5", "basis": "adjusted"}
        made_up = {"unit": "usd", "value": "6", "basis": "gaap"}
        answers = {"d1": {"records": [good, {"unit": "percent", "value": "21"}], "refused": 1}}
        answers |= {"d2": {"records": [made_up], "refused": 0}, "d3": {"records": [], "refused": 0}}
        got = scoring.records(answers, key, {})
        self.assertEqual(got.right, {"d1": True, "d2": False, "d3": True})
        want = {"score": 0.6, "found": 0.5, "clean": round(2 / 3, 4), "repeated": 0, "unanswered": 0, "refused": 0.25}
        self.assertEqual(got.metrics, want | {"noted.basis": 1.0})
        self.assertEqual(got.mistakes, {"d2": f"missed ['sales'], wrong [{made_up}]"})
        # A wrong description is counted apart, and no answer misses everything.
        got = scoring.records({"d2": {"records": [other], "refused": 0}}, {"d1": key["d1"], "d2": key["d2"]}, {})
        self.assertEqual((got.metrics["noted.basis"], got.metrics["found"], got.metrics["unanswered"]), (0.0, 0.5, 0.5))

    def test_the_pass_line_names_metrics_that_exist(self):
        line = {"least": {"score": 0.8, "recal.P1": 0.5}, "most": {"severe": 0}}
        self.assertEqual(scoring.verdict({"score": 0.9, "severe": 1}, line), ["recal.P1 None < 0.5", "severe 1 > 0"])

    def test_luck_is_an_exact_sign_test(self):
        first, second = {str(n): n > 7 for n in range(20)}, dict.fromkeys(map(str, range(20)), True)
        self.assertEqual(scoring.luck(first, second), (0, 8, 2 / 2**8))
        self.assertEqual(scoring.luck(first, first), (0, 0, 1.0))
        self.assertAlmostEqual(scoring.margin(0.9, 200), 0.0417, 3)


class Adapters(unittest.TestCase):
    def test_code_is_read_from_the_application(self):
        with tempfile.TemporaryDirectory() as root:
            (Path(root) / "reader.ts").write_text(
                "export const LIMIT: number = 3;\n"
                "export const known = (ids: string[], all: ReadonlySet<string>) => ids.filter((id) => all.has(id));\n"
            )
            calls = [{"file": "reader.ts", "name": "LIMIT"}]
            calls.append({"file": "reader.ts", "name": "known", "args": [["a", "z"], {"$set": ["a", "b"]}]})
            self.assertEqual(adapter.app_code(root, calls), [3, ["a"]])
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaisesRegex(SystemExit, "exports no OTHER"):
                adapter.app_code(root, [{"file": "reader.ts", "name": "OTHER"}])

    def test_a_declared_feature_is_asked_as_the_application_asks_it(self):
        feature = {
            "parts": [
                {"role": "system", "cache": True},
                {"text": "Sort mail. "},
                {"partial": "rules"},
                {"role": "user"},
                {"var": "mail"},
            ],
            "partials": {"rules": "Bills first."},
            "output": {"type": "string"},
            "maxOutputTokens": 700,
        }
        with mock.patch.object(adapter, "program", return_value=feature):
            declared = adapter.Declared({"root": ".", "replace": {"rules": "Bills last."}}, "sort.prompt")
            with self.assertRaisesRegex(SystemExit, "sort.prompt has no part base"):
                adapter.Declared({"root": ".", "replace": {"base": ""}}, "sort.prompt")
        request = declared.request("001", ["a"], {"mail": "A bill."})
        self.assertEqual((request["system"], request["user"]), ("Sort mail. Bills last.", "A bill."))
        self.assertIsNone(request["schema"])
        self.assertEqual(request["max_output_tokens"], 700)

    def test_a_reply_out_of_the_declared_format_is_none(self):
        feature = {"parts": [], "partials": {}, "output": {"type": "array", "maxItems": "top"}}
        with mock.patch.object(adapter, "program", return_value=feature):
            declared = adapter.Declared({"root": "."}, "pick.prompt")
        with mock.patch.object(
            adapter, "app_code", side_effect=lambda _, calls: [call["args"][1] == [1] for call in calls]
        ) as kit:
            self.assertEqual(declared.read(["[1]", "[1, 2]", "none"], {"top": 1}), [[1], None, None])
        self.assertEqual(kit.call_args.args[1][0]["args"], [{"type": "array", "maxItems": 1}, [1]])

    def test_a_fenced_reply_is_json_and_a_sentence_is_none(self):
        self.assertEqual(adapter.read_json('```json\n{"a": 1}\n```'), {"a": 1})
        self.assertIsNone(adapter.read_json("I cannot say."))


class Runs(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.sets = self.home / "sets"
        shutil.copytree(SAMPLES, self.sets)
        self.sit = self.home / "sitting"

    def go(self, *arguments):
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(printed):
            code = run.main([*arguments])
        return code, printed.getvalue()

    def ask(self, *arguments):
        return self.go("sample.sort", "--sets", str(self.sets), "--dir", str(self.sit), *arguments)

    def reply(self, answers):
        for one in json.loads((self.sit / "run.json").read_text())["requests"]:
            text = json.dumps({name: answers[name] for name in one["items"] if name in answers})
            (self.sit / "replies" / f"{one['id']}.txt").write_text(text)

    def program(self, name, body):
        """A stand-in for claude, cloudflared or curl, first on the PATH."""
        path = self.home / "bin" / name
        path.parent.mkdir(exist_ok=True)
        path.write_text(f"#!/usr/bin/env python3\nimport json, os, sys\n{body}\n")
        path.chmod(path.stat().st_mode | stat.S_IXUSR)
        changed = {"PATH": f"{path.parent}:{os.environ['PATH']}", "ANTHROPIC_API_KEY": "made-up"}
        self.enterContext(mock.patch.dict(os.environ, changed))

    def signed_in(self):
        self.program("cloudflared", "assert sys.argv[1:3] == ['access', 'token']\nprint('made.up.login')")

    def test_without_by_it_only_estimates(self):
        with mock.patch.object(run, "dollars", return_value=0.01):
            code, printed = self.ask()
        self.assertEqual(code, 0)
        self.assertIn("4 hold questions in 2 requests, sample-1 low\n  paid API about $0.02; subscription $0", printed)
        self.assertFalse(self.sit.exists())

    def test_a_sitting_by_hand_is_scored_later_and_recorded(self):
        self.assertEqual(self.ask("--by", "hand")[0], 1)
        asked = json.loads((self.sit / "requests" / "001.json").read_text())
        self.assertEqual((asked["model"], asked["effort"]), ("sample-1", "low"))
        self.reply(GOOD)
        cards = self.home / "cards.json"
        old = {"feature": "sample.sort", "model": "sample-1", "effort": "low", "passed": False}
        cards.write_text(json.dumps([old, {**old, "effort": "high"}]))
        scored = ["--sets", str(self.sets), "--scorecard", str(cards), "--by", "subagent"]
        code, printed = self.go("score", str(self.sit), *scored)
        self.assertEqual(code, 0, printed)
        kept = json.loads(cards.read_text())
        self.assertEqual([one["effort"] for one in kept], ["high", "low"])
        self.assertTrue(kept[1]["passed"])
        self.assertEqual((kept[1]["questions"], kept[1]["unsure"], kept[1]["transport"]), (3, 1, "subagent"))
        self.assertEqual(kept[1]["set_sha256"], load(self.sets / "sample.sort").digest())

    def test_a_corrected_key_scores_an_old_sitting_again_but_new_questions_do_not(self):
        self.ask("--by", "hand")
        self.reply(GOOD | {"b3": "today"})
        again = ["score", str(self.sit), "--sets", str(self.sets)]
        self.assertIn("score 66.7%", self.go(*again)[1])
        key, items = (self.sets / "sample.sort" / name for name in ("key.jsonl", "items.jsonl"))
        key.write_text(key.read_text().replace('["later", "never"]', '["later", "today"]'))
        self.assertIn("score 100.0%", self.go(*again)[1])
        items.write_text(items.read_text().replace("autumn", "spring"))
        self.assertIn("the questions changed", self.go(*again)[1])

    def test_held_back_mistakes_are_not_printed(self):
        self.ask("--by", "hand")
        self.reply(GOOD | {"b1": "never"})
        code, printed = self.go("score", str(self.sit), "--sets", str(self.sets))
        self.assertEqual(code, 1)
        self.assertIn("below the line: severe 0.3333 > 0", printed)
        self.assertNotIn("an appointment today", printed)
        self.assertIn("b1", json.loads((self.sit / "result.json").read_text())["mistakes"])

    def test_dev_questions_show_mistakes_and_never_pass(self):
        self.ask("--by", "hand", "--split", "dev")
        self.reply({"a1": "later", "a2": "never"})
        code, printed = self.go("score", str(self.sit), "--sets", str(self.sets))
        self.assertEqual(code, 0)
        self.assertIn("a1: today -> later: closes today", printed)
        self.assertIn("NOT PASSED", printed)

    def test_another_prompt_changes_the_digest(self):
        other = self.home / "prompt.txt"
        other.write_text("Say it again.")
        self.ask("--by", "hand", "--replace", "prompt", str(other))
        self.assertEqual(json.loads((self.sit / "requests" / "001.json").read_text())["system"], "Say it again.")
        code, printed = self.ask("--by", "hand")
        self.assertEqual(code, 2)
        self.assertIn("holds another sitting", printed)

    def test_the_subscription_never_sees_an_api_key(self):
        self.program(
            "claude",
            "assert 'ANTHROPIC_API_KEY' not in os.environ\n"
            "assert os.listdir('.') == ['system.txt'], os.listdir('.')\n"
            "ids = [one['id'] for one in json.load(sys.stdin)]\n"
            f"good = {GOOD!r}\n"
            "print(json.dumps({'structured_output': {name: good[name] for name in ids}, 'usage': {}}))",
        )
        code, printed = self.ask("--by", "claude")
        self.assertEqual(code, 0, printed)
        self.assertIn("PASSED", printed)

    def test_a_feature_without_an_effort_is_asked_with_the_routers(self):
        self.program(
            "claude", "print(json.dumps({'result': sys.argv[sys.argv.index('--effort') + 1], 'usage': {}}))"
        )
        asked = {"system": "Sort.", "user": "A bill."}
        for model, effort, want in (
            ("claude-haiku-5-5", "", "low"),
            ("claude-sonnet-5-5", "", "medium"),
            ("claude-haiku-5-5", "high", "high"),
        ):
            self.assertEqual(sitting.by_claude({**asked, "model": model, "effort": effort}).text, want)

    def test_the_paid_way_needs_yes_and_a_price(self):
        with mock.patch.object(run, "dollars", return_value=0.01):
            self.assertEqual(self.ask("--by", "api")[0], 2)
        with mock.patch.object(run, "dollars", return_value=None):
            self.assertEqual(self.ask("--by", "api", "--yes")[0], 2)
        self.assertFalse(self.sit.exists())

    def test_the_paid_way_stops_at_the_budget_and_goes_on(self):
        self.signed_in()
        self.program(
            "curl",
            "assert sys.stdin.read() == 'cookie: CF_Authorization=made.up.login\\n'\n"
            "assert 'x-csrf-token: 1' in sys.argv and not any('made.up' in one for one in sys.argv)\n"
            "asked = json.load(open(sys.argv[-1].removeprefix('@')))\n"
            "assert asked['instructions'][0]['cache']\n"
            f"good = {GOOD!r}\n"
            "output = json.dumps({one['id']: good[one['id']] for one in json.loads(asked['input'])})\n"
            "print(json.dumps({'output': output, 'usage': {'estimated_cost_microusd': 20000}}))",
        )
        with (
            mock.patch.object(run, "dollars", return_value=0.01),
            mock.patch.dict(sitting.AT_ONCE, {"api": 1}),
            mock.patch.object(run, "answer_all", lambda sit, by, budget, say: sitting.answer_all(sit, by, 0.01, say)),
        ):
            code, printed = self.ask("--by", "api", "--yes")
            self.assertEqual(code, 2)
            self.assertIn("stopped: $0.02 spent", printed)
        with mock.patch.object(run, "dollars", return_value=0.03):
            code, printed = self.ask("--by", "api", "--yes")
        self.assertEqual(code, 0, printed)
        self.assertIn("$0.04", printed)

    def test_a_refusal_is_said_and_nothing_is_kept(self):
        self.signed_in()
        self.program("curl", "print(json.dumps({'error': {'status': 'RESOURCE_EXHAUSTED'}}))")
        with mock.patch.object(run, "dollars", return_value=0.01):
            code, printed = self.ask("--by", "api", "--yes")
        self.assertEqual(code, 2)
        self.assertIn("RESOURCE_EXHAUSTED", printed)
        self.assertEqual(list((self.sit / "replies").iterdir()), [])

    def test_a_question_the_model_refuses_counts_as_unanswered(self):
        self.signed_in()
        calls = self.home / "calls"
        self.program(
            "curl",
            "asked = json.load(open(sys.argv[-1].removeprefix('@')))\n"
            f"open({str(calls)!r}, 'a').write('x')\n"
            f"good = {GOOD!r}\n"
            "ids = [one['id'] for one in json.loads(asked['input'])]\n"
            "usage = {'available': True, 'estimated_cost_microusd': 20000}\n"
            "refused = {'usage': usage, 'error': {'code': 9, 'reason': 'MODEL_REFUSED'}}\n"
            "print(json.dumps(refused if 'b1' in ids else {'output': json.dumps({i: good[i] for i in ids}),"
            " 'usage': usage}))",
        )
        with mock.patch.object(run, "dollars", return_value=0.03):
            code, printed = self.ask("--by", "api", "--yes")
            self.assertEqual(code, 1, printed)
            self.assertIn("request 001 has no answer: MODEL_REFUSED", printed)
            self.assertIn("$0.04", printed)
            card = json.loads((self.sit / "result.json").read_text())["card"]
            self.assertEqual(card["metrics"]["unanswered"], 0.3333)
            self.ask("--by", "api", "--yes")
        self.assertEqual(calls.read_text(), "xx")

    def test_a_failure_that_was_billed_counts_against_the_budget(self):
        self.signed_in()
        usage = {"available": True, "estimated_cost_microusd": 20000}
        late = json.dumps({"usage": usage, "error": {"code": 4, "reason": "MODEL_TIMEOUT"}})
        self.program("curl", f"print({late!r})")
        with mock.patch.object(run, "dollars", return_value=0.02), mock.patch.dict(sitting.AT_ONCE, {"api": 1}):
            for spent in (0.02, 0.04, 0.06):
                code, printed = self.ask("--by", "api", "--yes")
                self.assertEqual(code, 2)
                self.assertIn("MODEL_TIMEOUT", printed)
                self.assertAlmostEqual(sitting.Sitting(self.sit).cost(), spent)
            self.assertIn("stopped: $0.06 spent of the $0.06 allowed", self.ask("--by", "api", "--yes")[1])

    def test_without_a_login_nothing_is_asked(self):
        self.program("cloudflared", "sys.exit('Unable to find token for provided application.')")
        self.program("curl", "raise AssertionError('asked')")
        with mock.patch.object(run, "dollars", return_value=0.01):
            code, printed = self.ask("--by", "api", "--yes")
        self.assertEqual(code, 2)
        self.assertIn("not signed in to the Model Router: run `cloudflared access login https://", printed)

    def test_compare_says_when_a_difference_is_only_luck(self):
        for name, answers in (("one", GOOD), ("two", {"b1": "later", "b2": "never"})):
            self.sit = self.home / name
            self.ask("--by", "hand")
            self.reply(answers)
            self.go("score", str(self.sit), "--sets", str(self.sets))
        code, printed = self.go("compare", str(self.home / "one"), str(self.home / "two"))
        self.assertEqual(code, 0)
        self.assertIn("only the first right 1, only the second right 0: no clear difference", printed)
        self.assertIn("1 questions left out", printed)

    def test_a_sitting_stays_out_of_the_repositories(self):
        code, printed = self.go("sample.sort", "--sets", str(self.sets), "--by", "hand", "--dir", str(self.sets / "x"))
        self.assertEqual(code, 2)
        self.assertIn("outside the repositories", printed)

    def test_a_key_that_does_not_match_is_refused(self):
        key = self.sets / "sample.sort" / "key.jsonl"
        key.write_text(key.read_text().replace('"a1"', '"zz"'))
        with self.assertRaisesRegex(ExamError, r"\['a1', 'zz'\]"):
            load(self.sets / "sample.sort")


if __name__ == "__main__":
    unittest.main()
