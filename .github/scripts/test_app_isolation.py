"""Apps never import one another: python3 -m unittest discover -s .github/scripts

This is rule ISOLATION of tools/rules/rules.toml (what it means and how to fix a failure).

Root AGENTS.md: an app imports only its own code and the shared code in proto/ (the npm package @ziyixi/proto and the
Python package ziyixi-proto), contracts/ and packages/. tools/ is test, build and deploy tooling: an app's tests and
its build and deploy scripts may import it, the sources it ships never do; its tsconfig files may extend the shared
flags in tools/config, and its eslint.config.js may import the lint presets there. The website is stricter: of the
shared code it uses only proto/.

For every app of the service catalog this resolves
- the relative imports of its TypeScript and JavaScript files (static, re-export, side-effect, dynamic, require),
- the paths its Python files add to sys.path or load with importlib's spec_from_file_location, and
- the local dependencies of its package.json files (workspace:, file:, link:), the "paths" and "extends" of its tsconfig
  files and the path sources and workspace members of its pyproject.toml files,
and requires every target to lie in the app itself or in a directory the app may use. A bare specifier is an installed
package (covered by the package.json check) or a path alias. tsconfig "paths" are checked to stay in the app; the vite
and vitest aliases, which this does not read, map the same in-app prefixes ("@" to "." or "./src"). An alias followed
by `..` could still climb out, so a bare specifier may not have a `..` segment, which no package name has. Needs
Python 3.11+ (tomllib), as CI's ubuntu-24.04 python3 has; standard library only.
"""

import ast
import contextlib
import json
import os
import re
import subprocess
import sys
import unittest
from functools import cache
from pathlib import Path, PurePosixPath

try:
    import tomllib
except ModuleNotFoundError:
    if os.environ.get("GITHUB_ACTIONS") == "true":
        raise
    raise unittest.SkipTest(
        f"test_app_isolation needs Python 3.11+ (tomllib), this is {sys.version.split()[0]}: "
        "uv run --locked --only-group ci python -m unittest discover -s .github/scripts"
    ) from None

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
from catalog import load_catalog  # noqa: E402

APPS = tuple(load_catalog(REPO).apps)
SHARED = {"proto", "contracts", "packages"}
# The website's own boundary (docs/architecture.md, Website): no contract and no shared package.
SHARED_FOR = {"website": {"proto"}}
TOOLS = "tools"
# Directories whose files never reach a bundle or an image: only these may import tools/.
NOT_SHIPPED = {"test", "tests", "__tests__", "faults", "scripts", "deploy"}
# An app's own top-level tools/ holds scripts the owner or a deploy runs on a machine (backup download and restore,
# exports, deploy helpers): never in a bundle or an image either, so it may import tools/ too.
# tools/config holds the shared tool configuration (compiler flags, lint presets), not shipped code: an app's own config
# file of that tool may extend or import it, wherever the file is. Nothing of it reaches a bundle as code.
TOOL_CONFIG = ("tools", "config")
CONFIG_FILE = re.compile(r"tsconfig[\w.-]*\.json|eslint\.config\.[cm]?js")
SCRIPT_SUFFIXES = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}

# The specifier after `from`, `import`, `import(` or `require(`.
JS_IMPORT = re.compile(r"""(?:\bfrom|\bimport|\brequire)\s*\(?\s*['"]([^'"\n]+)['"]""")
PATH_CALLS = {"Path", "pathlib.Path", "str", "os.fspath", "os.path.abspath", "os.path.realpath"}
JSON_STRING = r'"(?:\\.|[^"\\])*"'


def tracked_files() -> list[PurePosixPath]:
    """Committed and new (not ignored) files, so generated code and node_modules are never read."""
    out = subprocess.run(
        ["git", "-C", str(REPO), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return [PurePosixPath(name) for name in out.split("\0") if name and (REPO / name).is_file()]


def js_imports(text: str) -> tuple[list[str], list[str]]:
    """(relative specifiers, bare specifiers that climb with a `..` segment, such as "@/../../watch/x")."""
    specifiers = JS_IMPORT.findall(text)
    relative = [s for s in specifiers if s.startswith(("./", "../"))]
    climbing = [s for s in specifiers if not s.startswith(("./", "../")) and ".." in s.split("/")]
    return relative, climbing


class Unresolved(Exception):
    """A path expression this static reader does not follow."""


class Unanchored(Exception):
    """A path built from a function parameter, such as pytest's tmp_path."""


PARAMETER, OPAQUE = object(), object()


def _constant(node: ast.expr) -> str:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    raise Unresolved(ast.unparse(node))


class _PathExpressions:
    """Follows a path expression of one module, `file`, to the path it names (python_paths)."""

    def __init__(self, file: Path):
        self.file = file

    def evaluate(self, node: ast.expr, scope: dict, depth: int = 0) -> Path:
        if depth > 50:
            raise Unresolved(ast.unparse(node))
        if isinstance(node, ast.Name):
            return self._name(node, scope, depth)
        if isinstance(node, ast.Call):
            return self._call(node, scope, depth)
        if isinstance(node, ast.Attribute) and node.attr == "parent":
            return self.evaluate(node.value, scope, depth + 1).parent
        if (
            isinstance(node, ast.Subscript)
            and isinstance(node.value, ast.Attribute)
            and node.value.attr == "parents"
            and isinstance(node.slice, ast.Constant)
            and isinstance(node.slice.value, int)
        ):
            return self.evaluate(node.value.value, scope, depth + 1).parents[node.slice.value]
        if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
            return self.evaluate(node.left, scope, depth + 1) / _constant(node.right)
        raise Unresolved(ast.unparse(node))

    def _name(self, node: ast.Name, scope: dict, depth: int) -> Path:
        if node.id == "__file__":
            return self.file
        bound = scope.get(node.id, OPAQUE)
        if bound is PARAMETER:
            raise Unanchored(node.id)
        if bound is OPAQUE:
            raise Unresolved(node.id)
        return self.evaluate(bound, scope, depth + 1)

    def _call(self, node: ast.Call, scope: dict, depth: int) -> Path:
        function = ast.unparse(node.func)
        if function in PATH_CALLS and len(node.args) == 1:
            return self.evaluate(node.args[0], scope, depth + 1)
        if function == "os.path.dirname" and len(node.args) == 1:
            return self.evaluate(node.args[0], scope, depth + 1).parent
        if function == "os.path.join" and node.args:
            return self.evaluate(node.args[0], scope, depth + 1).joinpath(*map(_constant, node.args[1:]))
        if isinstance(node.func, ast.Attribute):
            base, method = node.func.value, node.func.attr
            if method in {"resolve", "absolute"} and not node.args:
                return self.evaluate(base, scope, depth + 1)
            if method == "with_name" and len(node.args) == 1:
                return self.evaluate(base, scope, depth + 1).with_name(_constant(node.args[0]))
            if method == "joinpath":
                return self.evaluate(base, scope, depth + 1).joinpath(*map(_constant, node.args))
        raise Unresolved(ast.unparse(node))


class _PathReader(ast.NodeVisitor):
    """Collects the paths a module adds to sys.path or loads, following names in source order (python_paths)."""

    def __init__(self, file: Path):
        self.paths = _PathExpressions(file)
        self.found: list[Path] = []
        # A name maps to the expression it was last assigned, PARAMETER or OPAQUE; a missing name is OPAQUE.
        self.scope: dict[str, object] = {}

    def visit_FunctionDef(self, node):
        outer = self.scope
        # Closures see the module's names; parameters shadow them with an unknown value.
        self.scope = {**outer, **{arg.arg: PARAMETER for arg in ast.walk(node.args) if isinstance(arg, ast.arg)}}
        self.generic_visit(node)
        self.scope = outer

    visit_AsyncFunctionDef = visit_FunctionDef
    visit_Lambda = visit_FunctionDef

    # Any binding not followed below (a tuple target, for, with, an import) leaves its names OPAQUE.
    def visit_Name(self, node):
        if isinstance(node.ctx, ast.Store):
            self.scope[node.id] = OPAQUE

    def visit_alias(self, node):
        self.scope[node.asname or node.name.split(".")[0]] = OPAQUE

    def visit_Assign(self, node):
        self.generic_visit(node)
        for target in node.targets:
            if isinstance(target, ast.Name):
                self.scope[target.id] = node.value

    def visit_AnnAssign(self, node):
        self.generic_visit(node)
        if isinstance(node.target, ast.Name) and node.value:
            self.scope[node.target.id] = node.value

    visit_NamedExpr = visit_AnnAssign

    def visit_AugAssign(self, node):
        previous = self.scope.get(node.target.id, OPAQUE) if isinstance(node.target, ast.Name) else OPAQUE
        self.generic_visit(node)
        if isinstance(previous, ast.expr):
            self.scope[node.target.id] = ast.BinOp(previous, node.op, node.value)
        elif isinstance(node.target, ast.Name):
            self.scope[node.target.id] = previous

    def visit_Call(self, node):
        self.generic_visit(node)
        function = ast.unparse(node.func)
        if function == "sys.path.insert" and len(node.args) == 2:
            argument = node.args[1]
        elif function == "sys.path.append" and len(node.args) == 1:
            argument = node.args[0]
        elif function.endswith("spec_from_file_location") and len(node.args) >= 2:
            argument = node.args[1]
        else:
            return
        with contextlib.suppress(Unanchored):
            self.found.append(Path(os.path.normpath(self.paths.evaluate(argument, self.scope))))


def python_paths(source: str, file: Path) -> list[Path]:
    """Every path a module adds to sys.path or loads with spec_from_file_location.

    Names are followed in source order within their scope (ROOT = Path(__file__).absolute().parents[2], or
    ROOT: Path = ..., then path /= "x"). A path built from a function parameter (pytest's tmp_path) is not the
    module's own reach and is skipped. Any other form, a name bound by a tuple, for, with or import among them, raises
    Unresolved, so a new way of reaching another directory is looked at instead of passing silently.
    """
    reader = _PathReader(file)
    reader.visit(ast.parse(source))
    return reader.found


def violation(app: str, importer: PurePosixPath, target: Path) -> str | None:
    """Why `importer` (repository-relative, inside `app`) may not reach `target` (absolute), or None."""
    if not target.is_relative_to(REPO):
        return "leaves the repository"
    relative = target.relative_to(REPO)
    test_importer = bool(NOT_SHIPPED & set(importer.parts[1:-1])) or re.search(
        r"\.(test|spec)\.[cm]?[jt]sx?$", importer.name
    )
    if {"test", "tests", "__tests__"} & set(relative.parts) and not test_importer:
        return "ships, so it may not import a check-only test directory"
    parts = relative.parts
    top = parts[0] if parts else ""
    if top == app or top in SHARED_FOR.get(app, SHARED):
        return None
    if parts[:2] == TOOL_CONFIG and CONFIG_FILE.fullmatch(importer.name):
        return None
    if top == TOOLS:
        owner_tool = len(importer.parts) > 2 and importer.parts[1] == TOOLS
        return None if (NOT_SHIPPED & set(importer.parts[1:-1]) or owner_tool) else "ships, so it may not import tools/"
    return f"reaches {top or 'the repository root'}/"


def jsonc(text: str) -> dict:
    """tsconfig files are JSON with comments and trailing commas; strings such as "@/*" stay as they are."""
    text = re.sub(rf"({JSON_STRING})|/\*.*?\*/|//[^\n]*", lambda m: m.group(1) or "", text, flags=re.DOTALL)
    return json.loads(re.sub(rf"({JSON_STRING})|,(\s*[}}\]])", lambda m: m.group(1) or m.group(2), text))


@cache
def workspace_packages() -> dict[str, Path]:
    return {
        json.loads((REPO / name).read_text())["name"]: REPO / name.parent
        for name in tracked_files()
        if name.name == "package.json"
    }


def local_dependencies(name: PurePosixPath) -> list[tuple[str, Path]]:
    """(what, absolute target) of every local dependency, path alias or extended config a manifest declares."""
    path = REPO / name
    found = []
    if name.name == "package.json":
        data = json.loads(path.read_text())
        for section in ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies"):
            for package, spec in data.get(section, {}).items():
                local = re.fullmatch(r"(?:file|link):(.+)", spec)
                if local:
                    found.append((package, path.parent / local.group(1)))
                elif spec.startswith("workspace:"):
                    found.append((package, workspace_packages()[package]))
    elif re.fullmatch(r"tsconfig[\w.-]*\.json", name.name):
        data = jsonc(path.read_text())
        options = data.get("compilerOptions", {})
        base = path.parent / options.get("baseUrl", ".")
        for alias, targets in options.get("paths", {}).items():
            found += [(alias, base / target) for target in targets]
        extends = data.get("extends", [])
        for extended in [extends] if isinstance(extends, str) else extends:
            if extended.startswith("."):
                found.append(("extends", path.parent / extended))
    elif name.name == "pyproject.toml":
        data = tomllib.loads(path.read_text())
        uv = data.get("tool", {}).get("uv", {})
        for package, source in uv.get("sources", {}).items():
            if isinstance(source, dict) and "path" in source:
                found.append((package, path.parent / source["path"]))
        found += [("workspace", path.parent / member) for member in uv.get("workspace", {}).get("members", [])]
        root_uv = tomllib.loads((REPO / "pyproject.toml").read_text())["tool"]["uv"]
        members = {
            tomllib.loads((REPO / member / "pyproject.toml").read_text())["project"]["name"]: REPO / member
            for member in root_uv["workspace"]["members"]
        }
        dependencies = [*data.get("project", {}).get("dependencies", [])]
        for group in data.get("dependency-groups", {}).values():
            dependencies.extend(item for item in group if isinstance(item, str))
        for dependency in dependencies:
            package = re.split(r"[\s<>=!~;\[]", dependency, maxsplit=1)[0]
            if package in members:
                found.append((package, members[package]))
    return [(what, Path(os.path.normpath(target))) for what, target in found]


class AppIsolation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.files = [name for name in tracked_files() if name.parts[0] in APPS]
        cls.script_imports, cls.climbing_aliases = {}, {}
        for name in cls.files:
            if name.suffix in SCRIPT_SUFFIXES:
                path = REPO / name
                relative, climbing = js_imports(path.read_text(errors="ignore"))
                cls.script_imports[name] = [Path(os.path.normpath(path.parent / s)) for s in relative]
                if climbing:
                    cls.climbing_aliases[name] = climbing

    def assertAllowed(self, importer: PurePosixPath, target: Path, verb: str):
        reason = violation(importer.parts[0], importer, target)
        if reason:
            self.fail(f"{importer} {verb} {os.path.relpath(target, REPO)}, which {reason}")

    def test_scripts_import_only_their_app_and_the_shared_code(self):
        for name, targets in self.script_imports.items():
            for target in targets:
                with self.subTest(file=str(name), target=str(target)):
                    self.assertAllowed(name, target, "imports")
        # A pattern that silently matched nothing would pass the loop above.
        self.assertGreater(sum(map(len, self.script_imports.values())), 500)

    def test_no_alias_climbs_out_of_its_target(self):
        for name, specifiers in self.climbing_aliases.items():
            for specifier in specifiers:
                with self.subTest(file=str(name), specifier=specifier):
                    self.fail(f"{name} imports {specifier}: an alias may not climb with '..'; use a relative import")

    def test_the_todofy_ui_copies_nothing_from_mail_hero(self):
        """The UI is Todofy's own code (todofy/docs/implementation-order.md, S7): its source never names mail-hero or
        mail_hero, which also catches copied identifiers and comments. The product name "Mail Hero" may appear."""
        sources = [name for name in self.files if name.parts[:3] == ("todofy", "web", "src")]
        self.assertGreater(len(sources), 10)
        for name in sources:
            with self.subTest(file=str(name)):
                self.assertNotRegex((REPO / name).read_text(errors="ignore"), r"mail_hero|mail-hero")

    def test_only_tests_and_scripts_import_a_tool(self):
        """The apps' CPU tests and bundle-size checks do import tools/ (the scan sees them), and each target exists."""
        importers = {
            str(name): [target for target in targets if target.is_relative_to(REPO / TOOLS)]
            for name, targets in self.script_imports.items()
        }
        for name in (
            "mail-hero/cloudflare/test/cpu/native-ops-cpu.test.mjs",
            "dashboard/worker/test/runtime/cpu.test.ts",
            "mail-hero/deploy/bundle-size.mjs",
            "dashboard/deploy/bundle-size.mjs",
            "watch/worker/test/runtime/cpu.test.ts",
            "watch/deploy/bundle-size.mjs",
            "storage/web/scripts/finish-dist.mjs",
            "watch/web/scripts/finish-dist.mjs",
        ):
            self.assertTrue(importers.get(name), name)
        for name, targets in importers.items():
            for target in targets:
                with self.subTest(file=name, target=str(target)):
                    self.assertTrue(target.is_file())

    def test_python_reaches_only_its_app_and_the_shared_code(self):
        reached = set()
        for name in self.files:
            if name.suffix != ".py":
                continue
            path = REPO / name
            with self.subTest(file=str(name)):
                try:
                    targets = python_paths(path.read_text(), path)
                except Unresolved as error:
                    self.fail(f"{name}: cannot follow {error}; build the path from Path(__file__) and string parts")
                for target in targets:
                    self.assertAllowed(name, target, "loads")
                    reached.add(target.relative_to(REPO).as_posix())
        # The website relay's secret retirement uses the shared release tooling (a deploy script).
        self.assertIn("tools/cloud-release", reached)

    def test_local_dependencies_are_the_shared_code(self):
        declared = 0
        for name in self.files:
            for what, target in local_dependencies(name):
                with self.subTest(file=str(name), dependency=what):
                    self.assertAllowed(name, target, f"declares {what} at")
                declared += 1
        self.assertGreater(declared, 20)


class Rules(unittest.TestCase):
    """The readers and the rule on synthetic inputs, so a regression in them cannot pass the checks above vacuously."""

    def test_the_import_pattern_finds_every_form(self):
        text = (
            "import { connectCpuMeter } from '../../../../tools/workerd-cpu/workerd-cpu.mts';\n"
            "import {\n  checkWorkerBundle,\n} from '../../tools/bundle-size/bundle-size.mjs'\n"
            "export * from './local.ts'\n"
            "import './side-effect.css'\n"
            "const x = await import('../tools/x.mjs')\n"
            'const y = require("../y.cjs")\n'
            "import { z } from '@ziyixi/proto/ts/z'\n"
            "import { w } from 'vitest'\n"
            "import { v } from '@/lib/v'\n"
            'import { x } from "@/../../watch/worker/src/index";\n'
            "const u = await import('~/../u')\n"
            "import { t } from 'pkg..name/t'\n"
        )
        self.assertEqual(
            js_imports(text),
            (
                [
                    "../../../../tools/workerd-cpu/workerd-cpu.mts",
                    "../../tools/bundle-size/bundle-size.mjs",
                    "./local.ts",
                    "./side-effect.css",
                    "../tools/x.mjs",
                    "../y.cjs",
                ],
                ["@/../../watch/worker/src/index", "~/../u"],
            ),
        )

    def test_python_paths_follow_the_usual_spellings(self):
        file = REPO / "website" / "relay" / "deploy" / "retire.py"
        source = (
            "import importlib.util, os, sys\n"
            "from pathlib import Path\n"
            "ROOT = Path(__file__).absolute().parents[3]\n"
            "sys.path.insert(0, str(ROOT / 'tools/cloud-release'))\n"
            "TYPED: Path = Path(__file__).absolute().parents[3]\n"
            "sys.path.insert(0, str(TYPED / 'todofy' / 'core'))\n"
            "sys.path.append(os.path.join(os.path.dirname(__file__), 'lib'))\n"
            "importlib.util.spec_from_file_location('m', Path(__file__).with_name('m.py'))\n"
            "def load(tmp_path):\n"
            "    path = Path(__file__).parents[3]\n"
            "    path /= 'mail-hero/x.py'\n"
            "    importlib.util.spec_from_file_location('x', path)\n"
            "    importlib.util.spec_from_file_location('t', tmp_path / 'scratch.py')\n"
        )
        self.assertEqual(
            python_paths(source, file),
            [
                REPO / "tools" / "cloud-release",
                REPO / "todofy" / "core",
                file.parent / "lib",
                file.with_name("m.py"),
                REPO / "mail-hero" / "x.py",
            ],
        )
        # Bindings the reader does not follow fail loudly instead of passing as if they were a parameter.
        for binding in (
            "ROOT, HERE = Path(__file__).absolute().parents[3], Path(__file__).parent",
            "from paths import ROOT",
            "for ROOT in [Path(__file__).parents[3]]: pass",
            "with open(__file__) as ROOT: pass",
            "ROOT = Path(__file__)\nROOT, _ = somewhere()",
        ):
            with self.subTest(binding=binding), self.assertRaises(Unresolved):
                source = f"import sys\nfrom pathlib import Path\n{binding}\nsys.path.insert(0, str(ROOT / 'x'))\n"
                python_paths(source, file)
        with self.assertRaises(Unresolved):
            python_paths("import sys\nsys.path.insert(0, somewhere())\n", file)

    def test_tsconfig_comments_and_trailing_commas(self):
        text = '{\n  // comment\n  "compilerOptions": {"paths": {"@/*": ["./src/*"],}, /* block */},\n}\n'
        self.assertEqual(jsonc(text), {"compilerOptions": {"paths": {"@/*": ["./src/*"]}}})

    def test_the_rule(self):
        cases = {
            ("watch", "watch/worker/src/a.ts", "watch/web/src/b.ts"): None,
            (
                "watch",
                "watch/worker/src/a.ts",
                "watch/worker/test/fake.ts",
            ): "ships, so it may not import a check-only test directory",
            (
                "watch",
                "watch/worker/src/a.ts",
                "watch/worker/test",
            ): "ships, so it may not import a check-only test directory",
            ("watch", "watch/worker/test/a.test.ts", "watch/worker/test/fake.ts"): None,
            ("watch", "watch/deploy/smoke.mjs", "watch/worker/test/fake.ts"): None,
            (
                "newsletter",
                "newsletter/src/newsletter/service.py",
                "newsletter/tests/support/fakes.py",
            ): "ships, so it may not import a check-only test directory",
            ("watch", "watch/worker/src/a.ts", "proto/ts/x.ts"): None,
            ("watch", "watch/worker/src/a.ts", "contracts/ops-v1/ops-v1.ts"): None,
            ("watch", "watch/worker/src/a.ts", "packages/edge-auth/src/index.ts"): None,
            ("watch", "watch/worker/test/a.test.ts", "tools/workerd-cpu/workerd-cpu.mts"): None,
            ("watch", "watch/deploy/bundle-size.mjs", "tools/bundle-size/bundle-size.mjs"): None,
            (
                "watch",
                "watch/worker/src/a.ts",
                "tools/bundle-size/bundle-size.mjs",
            ): "ships, so it may not import tools/",
            ("watch", "watch/tools/backup-restore.ts", "tools/backup-restore/restore-kit.mts"): None,
            (
                "watch",
                "watch/worker/src/tools/a.ts",
                "tools/backup-restore/restore-kit.mts",
            ): "ships, so it may not import tools/",
            ("watch", "watch/worker/tsconfig.json", "tools/config/tsconfig.worker.json"): None,
            (
                "watch",
                "watch/worker/src/a.ts",
                "tools/config/tsconfig.worker.json",
            ): "ships, so it may not import tools/",
            (
                "watch",
                "watch/worker/tsconfig.json",
                "tools/bundle-size/bundle-size.mjs",
            ): "ships, so it may not import tools/",
            ("watch", "watch/worker/eslint.config.js", "tools/config/eslint.mjs"): None,
            (
                "watch",
                "watch/worker/eslint.config.js",
                "tools/bundle-size/bundle-size.mjs",
            ): "ships, so it may not import tools/",
            ("watch", "watch/worker/src/a.ts", "todofy/gateway/src/ops.ts"): "reaches todofy/",
            ("watch", "watch/worker/test/a.test.ts", "dashboard/worker/test/fake.ts"): "reaches dashboard/",
            ("watch", "watch/worker/src/a.ts", ".github/scripts/x.py"): "reaches .github/",
            ("website", "website/src/a.ts", "proto/ts/x.ts"): None,
            ("website", "website/src/a.ts", "contracts/ops-v1/ops-v1.ts"): "reaches contracts/",
            ("website", "website/src/a.ts", "packages/edge-auth/src/index.ts"): "reaches packages/",
            ("website", "website/relay/deploy/x.py", "tools/cloud-release"): None,
        }
        for (app, importer, target), expected in cases.items():
            with self.subTest(importer=importer, target=target):
                self.assertEqual(violation(app, PurePosixPath(importer), REPO / target), expected)
        self.assertEqual(
            violation("watch", PurePosixPath("watch/a.ts"), REPO.parent / "elsewhere"), "leaves the repository"
        )

    def test_every_catalog_app_is_scanned(self):
        tops = {name.parts[0] for name in tracked_files()}
        self.assertLessEqual(set(APPS), tops)
        self.assertGreaterEqual(len(APPS), 10)


if __name__ == "__main__":
    unittest.main()
