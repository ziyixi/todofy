#!/usr/bin/env python3
"""Make a new app from a template in tools/new-app, then regenerate everything that follows from its files.

    python3 tools/new_app.py <id> --name 名称 --description "一句话说明"
        --domain work|mail|info|money|platform [--target cloudflare|vps] [--icon NAME] [--accent HUE]

It writes `<id>/`: a Worker on `<id>.<zone>` that answers the owner's page behind Access and an `Ops` entrypoint Home
reads, or with `--target vps` a Go program on the VPS. README.md there says what comes next. Then it runs the
generators, which write every file outside that directory: tools/cloud-config/generate.py (the Worker's literals and its
secrets manifest), tools/service-catalog/catalog.py (Home's entry, status binding and type, the app switcher, Deploy's
release job and the secrets the release recipe passes, a VPS service's manifests and jobs, the reconcile's
list, the pnpm workspace, audit roots and test data), inventory.py, rebuild_order.py, drift_desired.py and
`pnpm install --lockfile-only` (left out with --no-lock). Nothing outside `<id>/` is edited by
hand: the acceptance test (tools/new-app/test_new_app.py) checks that every other changed file is one of these outputs.

It refuses an id that names an existing directory, Worker, host or Home binding, and a name or description that would
need escaping in TOML, TypeScript or HTML. The template declares the owner Access application. Infra apply creates
it after the change reaches main. The generated README describes how to record its identities and audience.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# Where the app runs (app.toml `target`), and its template.
TEMPLATES = {"cloudflare": "template", "vps": "template-vps"}
FIELD = re.compile(r"\{\{([a-z_]+)\}\}")
APP_ID = re.compile(r"[a-z][a-z0-9-]{0,28}[a-z0-9]")
# Plain text for a TOML string, a TypeScript template literal and an HTML text node alike.
PLAIN = re.compile(r"[^\"'`\\$<>&{}\x00-\x1f\x7f]{1,80}")
# The catalog's DOMAINS (tools/service-catalog/catalog.py, which refuses any other; the acceptance test compares them).
DOMAINS = ("work", "mail", "info", "money", "platform")
# Each generator, run from the repository root in this order (the catalog reads the configs generate.py writes).
GENERATORS = (
    ["tools/cloud-config/generate.py"],
    ["tools/service-catalog/catalog.py"],
    ["tools/service-catalog/inventory.py", "--generate"],
    ["tools/service-catalog/rebuild_order.py", "--write"],
    [".github/scripts/drift_desired.py"],
)
LOCK = ["pnpm", "install", "--lockfile-only"]
FORMATTED = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}


class NewAppError(ValueError):
    """A refusal that names the argument or the existing thing it clashes with."""


def manifests(root: Path) -> list[dict]:
    return [tomllib.loads(path.read_text()) for path in sorted(root.glob("*/app.toml"))]


def icon_names(root: Path) -> set[str]:
    """The icons both the switcher (packages/ui-shell) and Home's tiles (its ENTRY_ICONS, keyed by every entry's icon)
    draw."""
    switcher = (root / "packages/ui-shell/src/icon-paths.ts").read_text()
    tiles = (
        (root / "dashboard/web/src/components/status.tsx")
        .read_text()
        .split("const ENTRY_ICONS", 1)[1]
        .split("\n}", 1)[0]
    )
    return set(re.findall(r"^  '?([a-z][a-z-]*)'?:(?: |$)", switcher, re.MULTILINE)) & set(
        re.findall(r"^  '?([a-z][a-z-]*)'?: [A-Z]", tiles, re.MULTILINE)
    )


def hue_names(root: Path) -> set[str]:
    """The accents an entry already uses that are also the switcher's hues (packages/ui-tokens HUES)."""
    tokens = "".join(path.read_text() for path in sorted((root / "packages/ui-tokens/src").glob("*.ts")))
    block = re.search(r"export const HUES = \{\n(.*?)\n\}", tokens, re.DOTALL)
    if block is None:
        raise NewAppError("packages/ui-tokens has no HUES")
    used = {entry["accent"] for manifest in manifests(root) for entry in manifest.get("entries", [])}
    return set(re.findall(r"^  ([a-z]+): ", block.group(1), re.MULTILINE)) & used


def fields(
    root: Path, app: str, *, name: str, description: str, role: str, domain: str, icon: str, accent: str, group: str
) -> dict[str, str]:
    """Every value the template names, from the arguments and the next free places in the existing manifests."""
    if not APP_ID.fullmatch(app):
        raise NewAppError("id: lowercase letters, digits and hyphens, 2 to 30, starting with a letter")
    for label, value in (("name", name), ("description", description), ("role", role)):
        if not PLAIN.fullmatch(value) or "{{" in value:
            raise NewAppError(f"{label}: 1 to 80 characters, none of \" ' ` \\ $ < > & {{ }}")
    if domain not in DOMAINS:
        raise NewAppError("domain: one of " + ", ".join(DOMAINS))
    if icon not in icon_names(root):
        raise NewAppError("icon: one of " + ", ".join(sorted(icon_names(root))))
    if accent not in hue_names(root):
        raise NewAppError("accent: one of " + ", ".join(sorted(hue_names(root))))
    if (root / app).exists():
        raise NewAppError(f"{app}/ exists")
    existing = manifests(root)
    workers = [worker for manifest in existing for worker in manifest.get("workers", [])]
    entries = [entry for manifest in existing for entry in manifest.get("entries", [])]
    configs = [tomllib.loads((root / worker["config"]).read_text()) for worker in workers]
    binding = app.upper().replace("-", "_")
    if app in {config.get("name") for config in configs} | {label for worker in workers for label in worker["hosts"]}:
        raise NewAppError(f"{app} is already a Worker or host label")
    if app in {entry["id"] for entry in entries} or binding in {
        entry.get("status", {}).get("binding") for entry in entries
    }:
        raise NewAppError(f"{app} is already a Home entry or binding")
    # The places taken in its domain's part of the switcher.
    places = [
        manifest["platform"]["switcher"]["order"]
        for manifest in existing
        if manifest["domain"] == domain and "order" in manifest.get("platform", {}).get("switcher", {})
    ]
    profile = tomllib.loads((root / "config/cloud.toml").read_text())
    dates = sorted(config["compatibility_date"] for config in configs if "compatibility_date" in config)
    return {
        "app": app,
        "name": name,
        "description": description,
        "role": role,
        "domain": domain,
        "icon": icon,
        "accent": accent,
        "binding": binding,
        "prefix": binding,
        "worker_position": str(max(worker["position"] for worker in workers) + 1),
        "entry_position": str(max(entry["position"] for entry in entries) + 1),
        "entry_order": str(max([entry["order"] for entry in entries if entry["group"] == group], default=0) + 1),
        "switcher_order": str(max(places, default=0) + 1),
        "compatibility_date": dates[-1],
        # generate.py writes the host again from the zone and the label; the route needs one to start from.
        "host": app + "." + profile["zone"],
        "repository": profile["repository"],
        "dev_port": str(max(dev_ports(root), default=8786) + 1),
    }


def dev_ports(root: Path) -> list[int]:
    """The local ports the apps' `wrangler dev` commands already listen on."""
    return [
        int(port)
        for path in sorted(root.glob("*/worker/package.json"))
        for port in re.findall(r"wrangler dev [^\"]*--port (\d+)", path.read_text())
    ]


def render(text: str, values: dict[str, str], where: str) -> str:
    unknown = sorted(set(FIELD.findall(text)) - set(values))
    if unknown:
        raise NewAppError(f"{where}: unknown template fields {unknown}")
    return FIELD.sub(lambda match: values[match.group(1)], text)


def write_app(root: Path, values: dict[str, str], target: str) -> list[Path]:
    """The app's directory from the template; every template file ends in .tmpl, which the copy drops."""
    template = root / "tools/new-app" / TEMPLATES[target]
    written = []
    for source in sorted(template.rglob("*.tmpl")):
        relative = source.relative_to(template).as_posix().removesuffix(".tmpl")
        path = root / values["app"] / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(render(source.read_text(), values, relative))
        if relative.endswith(".mjs") and source.read_text().startswith("#!"):
            path.chmod(0o755)
        written.append(path)
    return written


def regenerate(root: Path, lock: bool) -> None:
    env = {**os.environ, "BUILD_WORKSPACE_DIRECTORY": str(root)}
    for command in GENERATORS:
        result = subprocess.run(
            [sys.executable, *command], cwd=root, env=env, capture_output=True, text=True, check=False
        )
        if result.returncode != 0:
            raise NewAppError(f"{command[0]} failed:\n{result.stdout}{result.stderr}")
    if lock:
        pnpm_env = os.environ.get("PNPM")
        pnpm = str(Path(pnpm_env).resolve()) if pnpm_env else shutil.which("pnpm")
        if pnpm is None:
            raise NewAppError(
                "pnpm is not installed: run `bazel run //tools:new_app` or `pnpm install --lockfile-only`"
            )
        subprocess.run([pnpm, *LOCK[1:]], cwd=root, check=True)


def format_app(root: Path, written: list[Path]) -> None:
    """Prettier over the app's TypeScript and JavaScript, so a long app name cannot leave a line its lint refuses.
    Uses Bazel's Prettier when invoked via `bazel run //tools:new_app`, or the root's installed Prettier."""
    prettier_env = os.environ.get("PRETTIER")
    prettier = Path(prettier_env).resolve() if prettier_env else (root / "node_modules" / ".bin" / "prettier")
    files = [str(path) for path in written if path.suffix in FORMATTED]
    if prettier.is_file() and files:
        env = {**os.environ, "BAZEL_BINDIR": ".", "JS_BINARY__NO_CD_BINDIR": "1"}
        subprocess.run([str(prettier), "--write", "--log-level", "warn", *files], cwd=root, env=env, check=True)


def main(argv: list[str] | None = None, root: Path | None = None) -> int:
    if root is None:
        workspace = os.environ.get("BUILD_WORKSPACE_DIRECTORY")
        root = Path(workspace) if workspace else ROOT
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("app", help="the app's id: its directory, Worker, host label and Home entry")
    parser.add_argument("--name", required=True, help="its display name (Home's tile and the switcher)")
    parser.add_argument("--description", required=True, help="one sentence for Home's tile and the page")
    parser.add_argument("--role", help="the Worker's role in the catalog (default: the name)")
    parser.add_argument(
        "--domain", required=True, help="which of the owner's five domains it belongs to: " + ", ".join(DOMAINS)
    )
    parser.add_argument("--target", choices=sorted(TEMPLATES), default="cloudflare", help="where it runs")
    parser.add_argument("--icon", default="globe", help="an icon both the switcher and Home draw")
    parser.add_argument("--accent", default="slate", help="an accent another entry uses (a ui-tokens hue)")
    parser.add_argument("--no-lock", action="store_true", help="leave pnpm-lock.yaml to a later lock update")
    args = parser.parse_args(argv)
    try:
        values = fields(
            root,
            args.app,
            name=args.name,
            description=args.description,
            role=args.role or args.name,
            domain=args.domain,
            icon=args.icon,
            accent=args.accent,
            # Home shows a tile for an owner page; the VPS services are part of the server's status.
            group="apps" if args.target == "cloudflare" else "hidden",
        )
        format_app(root, write_app(root, values, args.target))
        try:
            regenerate(root, lock=not args.no_lock)
        except NewAppError:
            print(f"The app's files are in {args.app}/; fix the cause and run the generators again.", file=sys.stderr)
            raise
    except NewAppError as error:
        print(f"new_app.py: {error}", file=sys.stderr)
        return 1
    print(f"{args.app}/ is ready: see {args.app}/README.md for its first release.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
