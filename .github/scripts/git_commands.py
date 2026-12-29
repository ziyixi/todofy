"""Finds the Git commands in a program's text that use the network (rule WORKFLOW): git_remote.py limits their time.

test_git_remote.py reads this repository's workflows, scripts and release programs with it, and the private repository's
own check its programs.

Standard library only.
"""

import ast
import re

NETWORK = ("clone", "fetch", "ls-remote", "pull", "push")
# Of these only `git remote update` and `git submodule update` use it.
WITH_UPDATE = ("remote", "submodule")
WORDS = rf"(?:{'|'.join(NETWORK)}|(?:{'|'.join(WITH_UPDATE)})\s+update)"
VALUE = r"""(?:"[^"]*"|'[^']*'|[^\s"'])+"""
# An option of Git itself: `-C <folder>`, `-c <setting>`, `--no-pager`, `$options`, `"${options[@]}"`.
OPTION = rf"""(?:-[cC]\s+{VALUE}|--?[a-z]{VALUE}|"\$[^"]*"|\$\S+)"""
SHELL = re.compile(rf"(?<![\w.-])git(?:\s+{OPTION})*\s+{WORDS}(?![\w-])(?P<arguments>[^\n]*)")
# Python in a workflow's text: `["git", "-C", path, "fetch", …]`.
LISTED = re.compile(rf"""["']git["']\s*,[^\]\n]*?["'](?:{"|".join(NETWORK)})["'][^\]\n]*""")
# The command's repository lies on the runner's own disk: no network.
LOCAL = re.compile(r"(?:\s+-\S+)*\s+\.\.?/")


def shell_commands(text: str) -> list[str]:
    """The network commands in shell text, without the comments."""
    lines = [line for line in text.replace("\\\n", " ").splitlines() if not line.lstrip().startswith("#")]
    found = [match[0] for line in lines for match in SHELL.finditer(line) if not LOCAL.match(match["arguments"])]
    found += [match[0] for line in lines for match in LISTED.finditer(line)]
    return [" ".join(command.split()) for command in found]


def is_git(node: ast.AST) -> bool:
    """`"git"`, or a name for it: `git`, `self.git`, `_git` and, in a list, `*git`."""
    if isinstance(node, ast.Starred):
        return is_git(node.value)
    name = node.value if isinstance(node, ast.Constant) else getattr(node, "attr", getattr(node, "id", None))
    return isinstance(name, str) and name.lstrip("_").lower() == "git"


def uses_network(arguments: list[ast.expr]) -> bool:
    """Whether what follows `git` names such a command: the first word that is no option nor an option's value."""
    words = [item.value if isinstance(item, ast.Constant) else None for item in arguments]
    while words and (words[0] is None or str(words[0]).startswith("-")):
        words = words[2 if words[0] in ("-c", "-C") else 1 :]
    return bool(words) and (words[0] in NETWORK or (words[0] in WITH_UPDATE and words[1:2] == ["update"]))


def python_commands(text: str) -> list[str]:
    """The network commands in a Python program: `["git", "fetch", …]`, a tuple of it, a call `git("fetch", …)` or
    `run("git", "fetch", …)`. A name with a star stands for the list or tuple that the program gives it."""
    nodes = list(ast.walk(ast.parse(text)))
    given: dict[str, list[ast.expr]] = {}
    for node in nodes:
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.List | ast.Tuple):
            given.update({target.id: node.value.elts for target in node.targets if isinstance(target, ast.Name)})

    def spelled(items: list[ast.expr]) -> list[ast.expr]:
        words: list[ast.expr] = []
        for item in items:
            named = isinstance(item, ast.Starred) and isinstance(item.value, ast.Name) and given.get(item.value.id)
            words += named or [item]
        return words

    found = []
    for node in nodes:
        if isinstance(node, ast.List | ast.Tuple):
            commands = [spelled(node.elts)]
        elif isinstance(node, ast.Call):
            commands = [[node.func, *spelled(node.args)], spelled(node.args)]
        else:
            continue
        if any(command and is_git(command[0]) and uses_network(command[1:]) for command in commands):
            found.append(ast.unparse(node))
    return found
