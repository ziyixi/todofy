"""Self-tests of the GitHub expression evaluator the workflow truth tables use (workflow_sources.evaluate).

Each case states GitHub's documented semantics, so a truth table built on the evaluator means what Actions does.
"""

import math
import unittest

from workflow_sources import (
    ExpressionError,
    evaluate,
    job_condition,
    needs_chain,
    reads_success,
    success_gaps,
    to_number,
    truthy,
    uses_status_function,
)


def value(expression, context=None, **options):
    return evaluate(expression, context or {}, **options)


class Literals(unittest.TestCase):
    def test_literals(self):
        self.assertIs(value("true"), True)
        self.assertIs(value("false"), False)
        self.assertIsNone(value("null"))
        self.assertEqual(value("711"), 711)
        self.assertEqual(value("2.5"), 2.5)
        self.assertEqual(value("0xff"), 255)
        self.assertEqual(value("1e3"), 1000.0)
        self.assertEqual(value("'It''s open source!'"), "It's open source!")
        # With or without the expression syntax around it.
        self.assertIs(value("${{ true }}"), True)
        self.assertIs(value("  ${{ false }}  "), False)


class Context(unittest.TestCase):
    def test_absent_inputs_and_event_fields_are_null(self):
        context = {"github.event_name": "push"}
        for expression in (
            "inputs.force_home",
            "github.event.workflow_run.head_sha",
            "vars.SYNTHETIC_SWITCH",
            "needs.select.outputs.proceed",
            "github.event['workflow_run'].id",
        ):
            with self.subTest(expression=expression):
                self.assertIsNone(value(expression, context))

    def test_dotted_and_indexed_properties_of_flat_or_nested_values(self):
        context = {
            "github.event.workflow_run.head_repository.full_name": "synthetic/repository",
            "github.event": {"inputs": {"Force_Home": "true"}, "commits": [{"id": "a"}, {"id": "b"}]},
            "needs.select.outputs.proceed": "true",
            "vars.SYNTHETIC_SWITCH": "old",
        }
        self.assertEqual(value("github.event.workflow_run.head_repository.full_name", context), "synthetic/repository")
        # Property names ignore case.
        self.assertEqual(value("github.event.inputs.force_home", context), "true")
        self.assertEqual(value("github.event['inputs']['FORCE_HOME']", context), "true")
        self.assertEqual(value("github.event.commits[1].id", context), "b")
        self.assertIsNone(value("github.event.commits[5].id", context))
        self.assertEqual(value("needs.select.outputs.proceed", context), "true")
        self.assertEqual(value("vars.synthetic_switch", context), "old")
        self.assertEqual(value("github.event.commits.*.id", context), ["a", "b"])

    def test_strict_evaluation_refuses_an_unset_value(self):
        with self.assertRaises(ExpressionError):
            value("inputs.force_home == 'true'", {"github.event_name": "push"}, strict=True)
        self.assertIs(value("inputs.force_home == 'true'", {"inputs.force_home": None}, strict=True), False)


class Coercion(unittest.TestCase):
    def test_the_falsy_values_are_false_zero_empty_null_and_nan(self):
        for falsy in (False, 0, -0.0, "", None, math.nan):
            with self.subTest(value=falsy):
                self.assertFalse(truthy(falsy))
        for true in (True, 1, -1, "false", "0", " ", [], {}):
            with self.subTest(value=true):
                self.assertTrue(truthy(true))
        self.assertIs(value("!''"), True)
        self.assertIs(value("!'false'"), False)
        self.assertIs(value("!inputs.resume", {"inputs.resume": None}), True)
        self.assertIs(value("!inputs.resume", {"inputs.resume": False}), True)

    def test_numbers_coerce_as_github_does(self):
        self.assertEqual(to_number(None), 0)
        self.assertEqual(to_number(True), 1)
        self.assertEqual(to_number(""), 0)
        self.assertEqual(to_number(" 12 "), 12.0)
        self.assertEqual(to_number("0x10"), 16)
        self.assertTrue(math.isnan(to_number("twelve")))
        self.assertTrue(math.isnan(to_number([])))
        # github.run_attempt is a string; an output compared with it, or a number, compares numerically.
        context = {"github.run_attempt": "2", "needs.admit.outputs.attempt": "2"}
        self.assertIs(value("needs.admit.outputs.attempt == github.run_attempt", context), True)
        self.assertIs(value("github.run_attempt == 2", context), True)
        self.assertIs(value("github.run_attempt == '02'", context), False)
        self.assertIs(value("github.run_attempt > 1", context), True)
        self.assertIs(value("'2' == 2.0"), True)

    def test_mixed_kinds_compare_as_numbers_and_nan_equals_nothing(self):
        self.assertIs(value("null == 0"), True)
        self.assertIs(value("null == ''"), True)
        self.assertIs(value("null == false"), True)
        self.assertIs(value("true == 1"), True)
        self.assertIs(value("'true' == true"), False)
        self.assertIs(value("'abc' == 0"), False)
        self.assertIs(value("'abc' != 0"), True)
        self.assertIs(value("inputs.app != ''", {"inputs.app": None}), False)


class Operators(unittest.TestCase):
    def test_string_equality_ignores_case(self):
        context = {"github.ref": "refs/heads/Main"}
        self.assertIs(value("github.ref == 'refs/heads/main'", context), True)
        self.assertIs(value("github.ref != 'REFS/HEADS/MAIN'", context), False)
        self.assertIs(value("'abc' < 'ABD'"), True)

    def test_and_or_return_an_operand_and_not_returns_a_boolean(self):
        self.assertEqual(value("'a' && 'b'"), "b")
        self.assertEqual(value("'' && 'b'"), "")
        self.assertEqual(value("0 || 'fallback'"), "fallback")
        self.assertEqual(value("'first' || 'fallback'"), "first")
        self.assertIs(value("!'a'"), False)
        self.assertIs(value("!!'a'"), True)
        # The ternary idiom.
        context = {"inputs.operation": "restore-check"}
        self.assertEqual(value("inputs.operation == 'restore-check' && 75 || 45", context), 75)
        self.assertEqual(value("inputs.operation == 'release' && 75 || 45", context), 45)

    def test_precedence_and_parentheses(self):
        # ! binds tighter than comparison, comparison tighter than &&, && tighter than ||.
        self.assertIs(value("true || false && false"), True)
        self.assertIs(value("(true || false) && false"), False)
        self.assertIs(value("!false == true"), True)
        # Operands that tell (!a) == b from !(a == b): false == 'b' and false == 1 are both false.
        self.assertIs(value("!'a' == 'b'"), False)
        self.assertIs(value("!3 == 1"), False)
        self.assertIs(value("!(1 == 1) || 2 > 1"), True)
        self.assertIs(value("1 < 2 == true"), True)

    def test_unreadable_expressions_fail(self):
        for expression in (
            "a ==",
            "(true",
            "true false",
            "a === b",
            "hashFiles('x')",
            "'unterminated",
            "a ? b : c",
            "${{ a }} && ${{ b }}",
        ):
            with self.subTest(expression=expression), self.assertRaises(ExpressionError):
                value(expression)


class Functions(unittest.TestCase):
    def test_contains_starts_with_ends_with_and_format(self):
        context = {"needs.a.result": "success", "needs.b.result": "failure", "needs.c.result": "skipped"}
        self.assertIs(value("contains(needs.*.result, 'failure')", context, needs=["a", "b"]), True)
        self.assertIs(value("contains(needs.*.result, 'skipped')", context, needs=["a", "b"]), False)
        self.assertIs(value("contains('Hello world', 'WORLD')"), True)
        self.assertIs(value("startsWith('refs/heads/main', 'REFS/')"), True)
        self.assertIs(value("endsWith('refs/heads/main', 'main')"), True)
        self.assertEqual(value("format('{0}-{1} {{x}}', 'a', 2)"), "a-2 {x}")
        self.assertEqual(value("join(needs.*.result, ',')", context, needs=["a", "c"]), "success,skipped")
        self.assertEqual(value("fromJSON('{\"a\": [1]}').a[0]"), 1)
        self.assertEqual(value("toJSON(true)"), "true")

    def test_status_functions_read_the_jobs_needs(self):
        context = {"needs.a.result": "success", "needs.b.result": "skipped", "needs.c.result": "failure"}
        self.assertIs(value("success()", context, needs=["a"]), True)
        self.assertIs(value("success()", context, needs=["a", "b"]), False)
        self.assertIs(value("success()", context, needs=[]), True)
        self.assertIs(value("success()", context, needs=["a"], cancelled=True), False)
        self.assertIs(value("failure()", context, needs=["a", "c"]), True)
        self.assertIs(value("failure()", context, needs=["a", "b"]), False)
        self.assertIs(value("always()", context, needs=["c"], cancelled=True), True)
        self.assertIs(value("cancelled()", context, needs=["a"], cancelled=True), True)
        self.assertIs(value("!cancelled()", context, needs=["c"]), True)
        with self.assertRaises(ExpressionError):
            value("success()", context)


class JobConditions(unittest.TestCase):
    def test_a_condition_without_a_status_function_also_needs_success(self):
        self.assertFalse(uses_status_function("github.ref == 'refs/heads/main'"))
        self.assertTrue(uses_status_function("${{ !cancelled() && true }}"))
        self.assertTrue(uses_status_function("always()"))
        # A context value named like a status function is not a call.
        self.assertFalse(uses_status_function("needs.success.result == 'success'"))
        context = {"needs.select.result": "success", "needs.plan.result": "skipped", "github.ref": "refs/heads/main"}
        job = {"needs": ["select", "plan"], "if": "github.ref == 'refs/heads/main'"}
        # A skipped need skips a job whose condition has no status function.
        self.assertFalse(job_condition(job, context))
        self.assertTrue(job_condition({**job, "if": "${{ !cancelled() && github.ref == 'refs/heads/main' }}"}, context))
        self.assertFalse(job_condition({**job, "if": "!cancelled()"}, context, cancelled=True))
        self.assertTrue(job_condition({"needs": "select", "if": "github.ref == 'refs/heads/main'"}, context))
        # No condition is success().
        self.assertTrue(job_condition({"needs": "select"}, context))
        self.assertFalse(job_condition({"needs": ["select", "plan"]}, context))
        self.assertTrue(job_condition({}, context))

    def test_given_the_workflow_the_status_functions_read_the_whole_needs_chain(self):
        # plan is skipped; admit runs past it; release, below admit, has no status function of its own.
        jobs = {
            "select": {},
            "plan": {"needs": "select", "if": "github.ref == 'refs/heads/main'"},
            "admit": {"needs": ["select", "plan"], "if": "!cancelled() && needs.plan.result != 'failure'"},
            "release": {"needs": ["select", "admit"], "if": "github.ref == 'refs/heads/main'"},
            "stated": {"needs": ["admit"], "if": "success() && github.ref == 'refs/heads/main'"},
            "explicit": {"needs": ["admit"], "if": "!cancelled() && needs.admit.result == 'success'"},
            "report": {"needs": ["admit"], "if": "failure()"},
        }
        self.assertEqual(needs_chain(jobs, jobs["release"]), ["select", "admit", "plan"])
        self.assertEqual(needs_chain(jobs, jobs["select"]), [])
        context = {
            "github.ref": "refs/heads/main",
            "needs.select.result": "success",
            "needs.plan.result": "skipped",
            "needs.admit.result": "success",
        }
        # Reading the direct needs alone, release would run; GitHub skips it (actions/runner#491, #2205).
        self.assertTrue(job_condition(jobs["release"], context))
        self.assertFalse(job_condition(jobs["release"], context, jobs=jobs))
        self.assertFalse(job_condition(jobs["stated"], context, jobs=jobs))
        self.assertTrue(job_condition(jobs["explicit"], context, jobs=jobs))
        self.assertTrue(job_condition(jobs["release"], {**context, "needs.plan.result": "success"}, jobs=jobs))
        # failure() is true for a failed ancestor too.
        failed = {**context, "needs.plan.result": "failure"}
        self.assertFalse(job_condition(jobs["report"], failed))
        self.assertTrue(job_condition(jobs["report"], failed, jobs=jobs))
        # Strictly, every ancestor's result must be set.
        with self.assertRaises(ExpressionError):
            job_condition(
                jobs["release"],
                {key: value for key, value in context.items() if "plan" not in key},
                strict=True,
                jobs=jobs,
            )

    def test_success_gaps_name_a_job_that_reads_success_below_one_that_runs_past_a_skip(self):
        self.assertTrue(reads_success({}))
        self.assertTrue(reads_success({"if": "github.ref == 'refs/heads/main'"}))
        self.assertTrue(reads_success({"if": "success() && true"}))
        self.assertFalse(reads_success({"if": "!cancelled() && true"}))
        self.assertFalse(reads_success({"if": "always()"}))
        # A context value named like the function is not a call.
        self.assertFalse(reads_success({"if": "always() && needs.success.result == 'success'"}))
        jobs = {
            "select": {},
            "plan": {"needs": "select", "if": "github.ref == 'refs/heads/main'"},
            "admit": {"needs": ["select", "plan"], "if": "!cancelled()"},
            "release": {"needs": ["select", "admit"], "if": "github.ref == 'refs/heads/main'"},
            "explicit": {"needs": ["admit"], "if": "!cancelled() && needs.admit.result == 'success'"},
            "after": {"needs": ["plan"]},
        }
        self.assertEqual(success_gaps(jobs), [("release", "admit", "plan")])
        jobs["release"]["if"] = "!cancelled() && needs.admit.result == 'success'"
        self.assertEqual(success_gaps(jobs), [])


if __name__ == "__main__":
    unittest.main()
