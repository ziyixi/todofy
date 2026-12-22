"""Read local composite steps for the repository's existing workflow safety tests.

This is a test reader, not a workflow generator. Only explicit local action calls, scalar inputs, steps a composite
selects by literal inputs and exact app selectors are expanded. Native job gates, permissions and concurrency remain in
the real workflow and are tested separately, with `evaluate` and `job_condition` below: an evaluator of the GitHub
expressions those gates use, with GitHub's semantics.
"""

import functools
import json
import math
import re
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, overload

ROOT = Path(__file__).absolute().parents[2]


def workflow_data(path: Path) -> dict[str, Any]:
    import yaml

    # BaseLoader keeps Actions keys such as `on` and expression values as strings.
    # It only constructs dictionaries, lists and strings, never Python objects. libyaml's reads the workflows ten times
    # faster than Python's; a PyYAML built without libyaml lacks it.
    return yaml.load(path.read_text(), Loader=getattr(yaml, "CBaseLoader", yaml.BaseLoader))


def jobs(text: str) -> dict[str, str]:
    body = text.split("\njobs:\n", 1)[1]
    parts = re.split(r"^  ([a-z][a-z0-9-]*):\n", body, flags=re.MULTILINE)
    return dict(zip(parts[1::2], parts[2::2], strict=True))


def steps(body: str) -> list[str]:
    return ["      - " + part for part in re.split(r"^      - ", body, flags=re.MULTILINE)[1:]]


def select_by_literal_inputs(children: list[str], values: dict[str, str], action: str) -> list[str]:
    """Keep or drop the steps a composite selects by literal inputs (`if: inputs.<name> == 'value'`, joined
    with &&), as Actions does for this call. A condition on any other value stays for the caller's guard."""
    term = r"inputs\.([a-z0-9-]+) ([!=]=) '([^']*)'"
    selected = []
    for child in children:
        condition = re.search(r"^        if: (.+)\n", child, re.MULTILINE)
        if condition is None or not re.fullmatch(term + r"(?: && " + term + r")*", condition.group(1)):
            selected.append(child)
            continue
        comparisons = re.findall(term, condition.group(1))
        for name, _, _ in comparisons:
            if name not in values:
                raise ValueError(f"Unresolved action input: {action} / {name}")
        if any("${{" in values[name] for name, _, _ in comparisons):
            selected.append(child)
        elif all(
            (values[name].strip("'\"") == expected) == (operator == "==") for name, operator, expected in comparisons
        ):
            selected.append(child.replace(condition.group(0), "", 1))
    return selected


def _input_substitution(values: dict[str, str], action: str) -> Callable[[re.Match[str]], str]:
    """re.sub's replacement for an action's input expression: the composite call's value, or an error naming it."""

    def substitute(match: re.Match[str]) -> str:
        key = match.group(1)
        if key not in values:
            raise ValueError(f"Unresolved action input: {action} / {key}")
        return values[key]

    return substitute


def expand_actions(block: str, root: Path = ROOT) -> str:
    """Expose action steps at workflow indentation, resolving their explicit inputs."""
    if "    steps:\n" not in block:
        return block
    header, body = block.split("    steps:\n", 1)
    expanded = []
    for step in steps(body):
        call = re.search(r"^        uses: (\./\.github/actions/[a-z0-9-]+)$", step, re.MULTILINE)
        if not call:
            expanded.append(step)
            continue
        action = (root / call.group(1) / "action.yml").read_text()
        values = dict(re.findall(r"^          ([a-z0-9-]+): (.+)$", step, re.MULTILINE))
        inner = action.split("  steps:\n", 1)[1]
        inner = "\n".join("  " + line if line else line for line in inner.splitlines()) + "\n"
        substitute = _input_substitution(values, call.group(1))
        inner = re.sub(r"\$\{\{ fromJSON\(inputs\.([a-z0-9-]+)\) \}\}", substitute, inner)
        inner = re.sub(r"\$\{\{ inputs\.([a-z0-9-]+) \}\}", substitute, inner)
        inner = "".join(select_by_literal_inputs(steps(inner), values, call.group(1)))
        # The release action's guard is a bare expression; other inputs are full expressions.
        if "inputs.required" in inner:
            required = values["required"]
            inner = inner.replace("inputs.required", required.removeprefix("${{ ").removesuffix(" }}"))
        guard = re.search(r"^        if: (.+)$", step, re.MULTILINE)
        if guard:
            # The shared installer has no per-step guard; its composite call supplies it.
            guarded = []
            for child in steps(inner):
                if not re.search(r"^        if:", child, re.MULTILINE):
                    first, rest = child.split("\n", 1)
                    child = first + "\n        if: " + guard.group(1) + "\n" + rest
                guarded.append(child)
            inner = "".join(guarded)
        # Composite actions can share the small workspace installer.
        inner = expand_actions("    steps:\n" + inner, root).split("    steps:\n", 1)[1]
        expanded.append(inner)
    return header + "    steps:\n" + "".join(expanded)


def release_jobs() -> dict[str, str]:
    """One concrete view per app, for the existing app-specific safety assertions."""
    block = jobs((ROOT / ".github/workflows/worker-release.yml").read_text())["release"]
    header, body = block.split("    steps:\n", 1)
    calls = steps(body)
    result = {}
    for call in calls:
        app_match = re.search(r"uses: \./\.github/actions/release-([a-z-]+)", call)
        if not app_match:
            continue
        app = app_match.group(1)
        selected = []
        for step in calls:
            if ".github/actions/release-" in step and step != call:
                continue
            target = re.search(
                r"^        if: (?:always\(\) && )?inputs.app == '([a-z-]+)'(?: && .+)?$", step, re.MULTILINE
            )
            if target and target.group(1) != app:
                continue
            if target:
                step = step.replace(f"inputs.app == '{app}' && ", "", 1)
                step = step.replace(f"always() && inputs.app == '{app}'", "always()", 1)
            selected.append(step)
        concrete = header.replace("${{ inputs.app }}", app)
        concrete = re.sub(
            r"^      url: .*",
            "      url: ${{ steps.config.outputs.url }}",
            concrete,
            flags=re.MULTILINE,
        )
        concrete = concrete.replace(
            "${{ inputs.app == 'website-relay' && 10 || 15 }}",
            "10" if app == "website-relay" else "15",
        )
        result[app + "-deploy"] = expand_actions(concrete + "    steps:\n" + "".join(selected))
    return result


def effective_ci() -> str:
    """ci.yml, followed by the Deploy workflow's jobs (deploy.yml releases the controlled units), with each release
    job's recipe expanded: a release job's checks hold in whichever workflow runs it."""
    source = (ROOT / ".github/workflows/ci.yml").read_text().rstrip("\n") + "\n\n"
    source += (ROOT / ".github/workflows/deploy.yml").read_text().split("\njobs:\n", 1)[1]
    releases = release_jobs()
    for name, caller in jobs(source).items():
        if re.search(r"^      check_only: true$", caller, re.MULTILINE):
            # The shared recipe check runs every recipe user's read-only preflight and deploys nothing, so it has no
            # single app to expand; test_worker_release_workflow checks that check_only stops before any release step.
            continue
        if "uses: ./.github/workflows/worker-release.yml" in caller:
            checked = caller.split("    permissions:\n", 1)[0]
            recipe = "    runs-on:" + releases[name].split("    runs-on:", 1)[1]
            # Shell fixtures run against their fixture root, not a nested source checkout.
            recipe = recipe.replace(".release-source/", "").replace(
                "working-directory: .release-source\n", "working-directory: .\n"
            )
            replacement = checked + recipe
        else:
            replacement = expand_actions(caller)
        source = source.replace("  " + name + ":\n" + caller, "  " + name + ":\n" + replacement)
    return source


# GitHub Actions expressions (https://docs.github.com/actions/reference/workflows-and-actions/expressions), as the job
# and step gates use them: literals, dotted and indexed context properties (an absent one is null), `*` filters, `!`,
# `<`, `<=`, `>`, `>=`, `==`, `!=`, `&&`, `||`, parentheses, the status functions and the string and JSON functions.
# A context is a flat mapping of dotted names ("github.event.workflow_run.head_sha", "needs.select.outputs.proceed",
# "inputs.force_home", "vars.X") to values; a value may also be a nested dictionary or list.
STATUS_FUNCTIONS = ("success", "failure", "always", "cancelled")
# A value an expression reads or computes: null, a boolean, a number, a string, or a nested list or dictionary from a
# context or fromJSON. GitHub coerces between them at run time (to_number, to_string, truthy), so the evaluator
# dispatches on _kind rather than on static types.
type Value = Any
# A token is (kind, text); the parser's end-of-input token is (None, None).
type Token = tuple[str, str]
# A syntax tree node: a tuple whose first item names its kind (literal, context, property, index, filter, not, binary,
# call) and whose other items are its operands.
type Node = tuple[Any, ...]
_TOKENS = re.compile(
    r"\s*(?:(?P<string>'(?:[^']|'')*')"
    r"|(?P<number>(?:0x[0-9a-fA-F]+|[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(?![A-Za-z0-9_]))"
    r"|(?P<operator>==|!=|<=|>=|&&|\|\||[!<>()\[\],.*])"
    r"|(?P<name>[A-Za-z_][A-Za-z0-9_-]*))"
)
_NUMBER = re.compile(r"-?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")


class ExpressionError(ValueError):
    """An expression this evaluator does not read: an Actions gate it would misjudge fails the test instead."""


def _tokens(expression: str) -> list[Token]:
    tokens, position = [], 0
    expression = expression.strip()
    while position < len(expression):
        match = _TOKENS.match(expression, position)
        if match is None or match.end() == position or match.lastgroup is None:
            raise ExpressionError("unreadable expression at " + str(position))
        kind = match.lastgroup
        tokens.append((kind, match.group(kind)))
        position = match.end()
    return tokens


def _kind(value: Value) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    return "object"


def to_number(value: Value) -> float:
    """GitHub's coercion: null 0, booleans 1 and 0, a JSON number string its value ('' is 0), anything else NaN."""
    kind = _kind(value)
    if kind == "null":
        return 0
    if kind in ("boolean", "number"):
        return int(value) if kind == "boolean" else value
    if kind == "string":
        text = value.strip()
        if text == "":
            return 0
        if re.fullmatch(r"0x[0-9a-fA-F]+", text):
            return int(text, 16)
        if _NUMBER.fullmatch(text):
            return float(text)
        return math.nan
    return math.nan


def to_string(value: Value) -> str:
    kind = _kind(value)
    if kind == "null":
        return ""
    if kind == "boolean":
        return "true" if value else "false"
    if kind == "number":
        return str(int(value)) if float(value).is_integer() else repr(value)
    if kind == "string":
        return value
    return "Array" if isinstance(value, list) else "Object"


def truthy(value: Value) -> bool:
    """Falsy are false, 0, -0, NaN, '' and null; everything else (the string 'false' included) is truthy."""
    kind = _kind(value)
    if kind == "number":
        return value != 0 and not math.isnan(value)
    if kind == "string":
        return value != ""
    return kind == "object" or bool(value)


def _compare(left: Value, right: Value) -> int | None:
    """-1, 0 or 1, or None when unordered: same kinds compare as such (strings ignoring case), others as numbers."""
    kinds = (_kind(left), _kind(right))
    if kinds == ("string", "string"):
        left, right = left.upper(), right.upper()
    elif kinds[0] == kinds[1] == "object":
        return 0 if left is right else None
    elif kinds[0] == kinds[1] in ("null", "boolean"):
        left, right = int(bool(left)), int(bool(right))
    else:
        left, right = to_number(left), to_number(right)
        if math.isnan(left) or math.isnan(right):
            return None
    return (left > right) - (left < right)


def _equal(left: Value, right: Value) -> bool:
    return _compare(left, right) == 0


class _Parser:
    def __init__(self, tokens: list[Token]) -> None:
        self.tokens, self.position = tokens, 0

    @overload
    def peek(self) -> Token | tuple[None, None]: ...
    @overload
    def peek(self, value: str) -> bool: ...
    def peek(self, value: str | None = None) -> Token | tuple[None, None] | bool:
        token = self.tokens[self.position] if self.position < len(self.tokens) else (None, None)
        return token if value is None else token[1] == value and token[0] == "operator"

    def take(self, value: str | None = None) -> Token:
        kind, text = self.peek()
        if kind is None or text is None or (value is not None and not self.peek(value)):
            raise ExpressionError("expected " + str(value))
        self.position += 1
        return kind, text

    def parse(self) -> Node:
        node = self.binary(0)
        if self.position != len(self.tokens):
            raise ExpressionError("unexpected trailing tokens")
        return node

    # Lowest first: ||, &&, then equality, then ordering; ! binds tighter than all of them.
    LEVELS = (("||",), ("&&",), ("==", "!="), ("<", "<=", ">", ">="))

    def binary(self, level: int) -> Node:
        if level == len(self.LEVELS):
            return self.unary()
        node = self.binary(level + 1)
        while self.peek()[0] == "operator" and self.peek()[1] in self.LEVELS[level]:
            operator = self.take()[1]
            node = ("binary", operator, node, self.binary(level + 1))
        return node

    def unary(self) -> Node:
        if self.peek("!"):
            self.take("!")
            return ("not", self.unary())
        return self.postfix()

    def postfix(self) -> Node:
        node = self.primary()
        while True:
            if self.peek("."):
                self.take(".")
                kind, value = self.take()
                if kind == "name":
                    node = ("property", node, value)
                elif (kind, value) == ("operator", "*"):
                    node = ("filter", node)
                else:
                    raise ExpressionError("bad property")
            elif self.peek("["):
                self.take("[")
                index = self.binary(0) if not self.peek("*") else ("star",)
                if index == ("star",):
                    self.take("*")
                self.take("]")
                node = ("filter", node) if index == ("star",) else ("index", node, index)
            else:
                return node

    def primary(self) -> Node:
        kind, value = self.take()
        if kind == "string":
            return ("literal", value[1:-1].replace("''", "'"))
        if kind == "number":
            if value.startswith("0x"):
                return ("literal", int(value, 16))
            return ("literal", int(value) if value.isdigit() else float(value))
        if kind == "operator" and value == "(":
            node = self.binary(0)
            self.take(")")
            return node
        if kind == "name":
            if value in ("true", "false"):
                return ("literal", value == "true")
            if value == "null":
                return ("literal", None)
            if self.peek("("):
                self.take("(")
                arguments = []
                while not self.peek(")"):
                    arguments.append(self.binary(0))
                    if not self.peek(")"):
                        self.take(",")
                self.take(")")
                return ("call", value, arguments)
            return ("context", value)
        raise ExpressionError("unexpected token")


def _child(value: Value, key: Value) -> Value:
    if isinstance(value, dict):
        return next((item for name, item in value.items() if str(name).lower() == str(key).lower()), None)
    if isinstance(value, list) and _kind(key) == "number" and not math.isnan(key) and float(key).is_integer():
        return value[int(key)] if 0 <= int(key) < len(value) else None
    return None


class _Evaluation:
    def __init__(
        self,
        context: Mapping[str, Value],
        needs: Sequence[str] | None,
        cancelled: bool,
        strict: bool,
        chain: Sequence[str] | None = None,
    ) -> None:
        self.context = context
        self.lowered = {str(name).lower(): name for name in context}
        self.needs, self.cancelled, self.strict = needs, cancelled, strict
        # The jobs whose results success() and failure() read: the direct needs, or the whole needs chain.
        self.chain = needs if chain is None else chain

    def lookup(self, parts: Sequence[Value], *, required: bool = True) -> Value:
        """A flat dotted key, or the longest flat prefix descended into; null when absent (an error when strict)."""
        for cut in range(len(parts), 0, -1):
            name = self.lowered.get(".".join(str(part) for part in parts[:cut]).lower())
            if name is not None:
                value = self.context[name]
                for part in parts[cut:]:
                    value = _child(value, part)
                return value
        if self.strict and required:
            raise ExpressionError("unset context value " + ".".join(str(part) for part in parts))
        return None

    def children(self, parts: Sequence[Value]) -> list[Value]:
        """What a `*` filter over a context path lists: `needs.*` lists the job's needs."""
        if [str(part).lower() for part in parts] == ["needs"] and self.needs is not None:
            return list(self.needs)
        nested = self.lookup(parts, required=False)
        if isinstance(nested, dict):
            return list(nested)
        if isinstance(nested, list):
            return list(range(len(nested)))
        prefix = ".".join(str(part) for part in parts).lower() + "."
        names = []
        for name in self.context:
            lowered = str(name).lower()
            if lowered.startswith(prefix) and lowered[len(prefix) :].split(".", 1)[0] not in names:
                names.append(lowered[len(prefix) :].split(".", 1)[0])
        return names

    def paths(self, node: Node) -> list[list[Value]] | None:
        """The context paths a property chain names (several after a `*` filter), or None for any other node."""
        kind = node[0]
        if kind == "context":
            return [[node[1]]]
        if kind in ("property", "filter", "index"):
            parents = self.paths(node[1])
            if parents is None:
                return None
            if kind == "property":
                return [[*path, node[2]] for path in parents]
            if kind == "filter":
                return [[*path, child] for path in parents for child in self.children(path)]
            key = self.value(node[2])
            return [[*path, key] for path in parents]
        return None

    def value(self, node: Node) -> Value:
        kind = node[0]
        if kind == "literal":
            return node[1]
        paths = self.paths(node)
        if paths is not None:
            if self.filtered(node):
                return [self.lookup(path) for path in paths]
            return self.lookup(paths[0])
        if kind == "property":
            return _child(self.value(node[1]), node[2])
        if kind == "index":
            return _child(self.value(node[1]), self.value(node[2]))
        if kind == "filter":
            parent = self.value(node[1])
            return list(parent.values()) if isinstance(parent, dict) else parent if isinstance(parent, list) else []
        if kind == "not":
            return not truthy(self.value(node[1]))
        if kind == "binary":
            return self.binary(node)
        if kind == "call":
            return self.call(node[1], node[2])
        raise ExpressionError("unknown node")

    @staticmethod
    def filtered(node: Node) -> bool:
        while node[0] in ("property", "index", "filter"):
            if node[0] == "filter":
                return True
            node = node[1]
        return False

    def binary(self, node: Node) -> Value:
        _, operator, left_node, right_node = node
        left = self.value(left_node)
        if operator == "&&":
            return self.value(right_node) if truthy(left) else left
        if operator == "||":
            return left if truthy(left) else self.value(right_node)
        right = self.value(right_node)
        order = _compare(left, right)
        if operator == "==":
            return order == 0
        if operator == "!=":
            return order != 0
        return order is not None and {"<": order < 0, "<=": order <= 0, ">": order > 0, ">=": order >= 0}[operator]

    def results(self) -> list[Value]:
        if self.chain is None:
            raise ExpressionError("a status function needs the job's needs")
        return [self.lookup(["needs", name, "result"]) for name in self.chain]

    def call(self, name: str, arguments: list[Node]) -> Value:
        lowered = name.lower()
        if lowered in STATUS_FUNCTIONS:
            if arguments:
                raise ExpressionError("status functions take no arguments")
            if lowered == "always":
                return True
            if lowered == "cancelled":
                return bool(self.cancelled)
            if lowered == "failure":
                return "failure" in self.results()
            return not self.cancelled and all(result == "success" for result in self.results())
        values = [self.value(argument) for argument in arguments]
        if lowered == "contains" and len(values) == 2:
            search, item = values
            if isinstance(search, list):
                return any(_equal(element, item) for element in search)
            return to_string(item).upper() in to_string(search).upper()
        if lowered in ("startswith", "endswith") and len(values) == 2:
            text, affix = to_string(values[0]).upper(), to_string(values[1]).upper()
            return text.startswith(affix) if lowered == "startswith" else text.endswith(affix)
        if lowered == "format" and values:

            def piece(text: str) -> str:
                if text in ("{{", "}}"):
                    return text[0]
                if re.fullmatch(r"\{[0-9]+\}", text):
                    return to_string(values[1 + int(text[1:-1])])
                return text

            return "".join(piece(text) for text in re.split(r"(\{\{|\}\}|\{[0-9]+\})", to_string(values[0])))
        if lowered == "join" and len(values) in (1, 2):
            separator = to_string(values[1]) if len(values) == 2 else ","
            items = values[0] if isinstance(values[0], list) else [values[0]]
            return separator.join(to_string(item) for item in items)
        if lowered == "tojson" and len(values) == 1:
            return json.dumps(values[0], indent=2)
        if lowered == "fromjson" and len(values) == 1:
            return json.loads(to_string(values[0]))
        raise ExpressionError("unsupported function " + name)


def _strip(expression: str) -> str:
    expression = expression.strip()
    if expression.startswith("${{") and expression.endswith("}}") and expression.count("${{") == 1:
        expression = expression[3:-2]
    elif "${{" in expression:
        raise ExpressionError("an embedded expression is not a condition")
    return expression.strip()


@functools.cache
def _tree(expression: str) -> Node:
    """An expression's syntax tree (nested tuples), parsed once: truth tables evaluate the same gate many times."""
    return _Parser(_tokens(_strip(expression))).parse()


def evaluate(
    expression: str,
    context: Mapping[str, Value],
    *,
    needs: Sequence[str] | None = None,
    cancelled: bool = False,
    strict: bool = False,
) -> Value:
    """The value of an Actions expression (with or without its `${{ }}`) in `context`; `needs` is the job's needs
    list, which `needs.*` and the status functions read, and `cancelled` whether the run was cancelled. With `strict`,
    every context value the expression reads must be set in `context` (None for a null one), so a truth table names
    each value for each event instead of relying on absence."""
    return _Evaluation(context, needs, cancelled, strict).value(_tree(expression))


def _calls(expression: str, names: Sequence[str]) -> bool:
    """Whether the expression calls one of `names` (a context value named like one is not a call)."""
    tokens = _tokens(_strip(expression))
    return any(
        kind == "name" and value.lower() in names and following == ("operator", "(")
        for (kind, value), following in zip(tokens, [*tokens[1:], (None, None)], strict=True)
    )


def uses_status_function(expression: str) -> bool:
    """Whether the expression calls success(), failure(), always() or cancelled()."""
    return _calls(expression, STATUS_FUNCTIONS)


def _direct_needs(job: Mapping[str, Any]) -> list[str]:
    needs = job.get("needs", [])
    return [needs] if isinstance(needs, str) else list(needs)


def needs_chain(jobs: Mapping[str, Mapping[str, Any]], job: Mapping[str, Any]) -> list[str]:
    """Every job in `job`'s needs chain: its needs, their needs and so on, each once, nearest first."""
    chain, pending = [], _direct_needs(job)
    while pending:
        name = pending.pop(0)
        if name not in chain:
            chain.append(name)
            pending.extend(_direct_needs(jobs[name]))
    return chain


def reads_success(job: Mapping[str, Any]) -> bool:
    """Whether a job's condition reads success(): it calls it, or calls no status function, so GitHub adds it."""
    expression = job.get("if", "success()")
    return not uses_status_function(expression) or _calls(expression, ("success",))


def success_gaps(jobs: Mapping[str, Mapping[str, Any]]) -> list[tuple[str, str, str]]:
    """(job, need, ancestor) for each job that reads success() and has a direct need that does not, above which an
    ancestor has a condition of its own. That ancestor can be skipped while the need still runs; GitHub's success()
    then skips the job too (it reads the whole needs chain), which a reading of the direct needs alone would miss."""
    gaps: list[tuple[str, str, str]] = []
    for name, job in jobs.items():
        if not reads_success(job):
            continue
        for need in _direct_needs(job):
            if reads_success(jobs[need]):
                continue
            gaps.extend((name, need, ancestor) for ancestor in needs_chain(jobs, jobs[need]) if "if" in jobs[ancestor])
    return gaps


def job_condition(
    job: Mapping[str, Any],
    context: Mapping[str, Value],
    *,
    cancelled: bool = False,
    strict: bool = False,
    jobs: Mapping[str, Mapping[str, Any]] | None = None,
) -> bool:
    """Whether Actions runs a job: its `if` (none means `success()`), with `success() &&` in front when the
    expression calls no status function, as GitHub applies it. `needs.*` lists the job's direct needs. success() and
    failure() read the direct needs' results or, given the workflow's `jobs`, those of every job in the needs chain
    (each must be set in `context`): on GitHub a skipped or failed ancestor fails success() even when every job
    between ran (actions/runner#491, #2205), so a job below one that runs past a skip states its own status function."""
    needs = _direct_needs(job)
    chain = needs if jobs is None else needs_chain(jobs, job)
    expression = job.get("if", "success()")
    if not uses_status_function(expression):
        expression = "success() && (" + _strip(expression) + ")"
    return truthy(_Evaluation(context, needs, cancelled, strict, chain).value(_tree(expression)))
