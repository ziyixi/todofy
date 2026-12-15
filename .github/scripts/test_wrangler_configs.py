"""Checks across the apps' Wrangler configs and ci.yml: python3 -m unittest discover -s .github/scripts

This is rule WRANGLER of tools/rules/rules.toml (what it means and how to fix a failure).

Needs Python 3.11+ (tomllib), as CI's ubuntu-24.04 python3 (3.12) has. With an older python3 (macOS ships
3.9) this module is skipped with a message, and the other script tests still run; run all of them with
    uv run --locked --only-group ci python -m unittest discover -s .github/scripts
Under GitHub Actions a missing tomllib is an error, never a skip.

Every Worker's production config is one committed file named wrangler.toml in the folder that names the
Worker, and its top level is production (no [env.*], no keep_vars). What is never committed (personal values,
operational switches, the build) is added at deploy by each app's deploy-vars wrapper, which refuses a missing
value; these tests keep ci.yml, the wrappers and the configs in step. They read other apps' folders, which is
why they live here and not in any app (root AGENTS.md). Standard library only.
"""

import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import ClassVar

from workflow_sources import effective_ci, workflow_data
from workflow_sources import jobs as source_jobs

try:
    import tomllib
except ModuleNotFoundError:
    if os.environ.get("GITHUB_ACTIONS") == "true":
        raise
    raise unittest.SkipTest(
        f"test_wrangler_configs needs Python 3.11+ (tomllib), this is {sys.version.split()[0]}: "
        "uv run --locked --only-group ci python -m unittest discover -s .github/scripts"
    ) from None

sys.path.insert(0, str(Path(__file__).parent))
import drift_desired
from ops_bindings import (
    PRIVATE_INFERENCE_APPS,
    PRIVATE_SOURCE,
    PublicSurface,
    home_only_findings,
    ops_entrypoint_findings,
    private_configs,
    private_findings,
    public_surface,
    surface_findings,
)
from ops_bindings import main as ops_bindings_main

REPO = Path(__file__).absolute().parents[2]
WORKFLOW = REPO / ".github" / "workflows" / "ci.yml"
# The Deploy workflow releases the controlled units (tools/deploy-state/README.md#desired-state); CI the rest.
DEPLOY_WORKFLOW = REPO / ".github" / "workflows" / "deploy.yml"


def release_source() -> str:
    """ci.yml followed by the Deploy workflow's jobs: the two workflows whose jobs release Workers."""
    return WORKFLOW.read_text().rstrip("\n") + "\n\n" + DEPLOY_WORKFLOW.read_text().split("\njobs:\n", 1)[1]


# Worker/config identity comes from the per-app catalog; hosts remain Wrangler-owned.
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
from catalog import load_catalog  # noqa: E402

PRODUCTION = load_catalog(REPO).worker_configs()
# Home's read-only entrypoint for the app switcher's private rows, which every owner page's Worker binds
# (test_ui_shell_apps.py).
SHELL_APPS = {"binding": "SHELL", "service": "home", "entrypoint": "ShellApps"}
# Configs of Workers that CI checks but does not deploy yet (no deploy job, no hostname, placeholder resource ids).
# They stay out of PRODUCTION, which the dashboard's drift check compares with the live account
# (drift_desired.py). The links app moved to PRODUCTION at L2 (links/docs/design.md section 11) and the watch app at W2
# (watch/docs/design.md section 11): empty.
UNDEPLOYED: dict[str, str] = {}
# Runtime-test configs stay next to their tests.
TEST_CONFIGS = {
    "todofy/wrangler.test.toml",
    "todofy/gateway/wrangler.test.toml",
    "todofy/gateway/wrangler.test-auth.toml",
    # mailsort's local development and smoke run (no AI binding, no routes, no account).
    "mailsort/wrangler.test.toml",
    # recall's local development (no routes, no account).
    "recall/wrangler.test.toml",
}


def _wrapper(spec: dict) -> tuple[str, str, list[str]]:
    """The wrapper, how CI calls it, and its production Workers, from drift_desired.py's entry (per mode for Todofy)."""
    if spec["language"] == "js":
        return spec["file"], r"deploy-vars\.mjs (exec|secrets)\b", [spec["vars"]]
    calls = "|".join(f"{verb} {mode}" for verb in ("exec", "secrets") for mode in spec["vars"])
    return spec["file"], rf"deploy_vars\.py ({calls})\b", list(spec["vars"].values())


# Each app with a deploy-vars wrapper: drift_desired.py's one map, read here as above.
WRAPPERS = {app: _wrapper(spec) for app, spec in drift_desired.WRAPPERS.items()}
# Worker vars that must never be committed: personal values (GitHub environment secrets) ...
PERSONAL_VARS = {
    "RECEIVE_ADDRESS",
    "ACCESS_OWNER",
    "ACCESS_OWNER_ALIASES",
    "REPORT_HMAC_KEY",
    "MAIL_FROM",
    "MAIL_TO",
}
# ... and the GitHub names they come from. In ci.yml they are only ever secrets (or checks' placeholders).
PERSONAL_INPUTS = {
    "MAIL_HERO_RECEIVE_ADDRESS",
    "MAIL_HERO_ACCESS_OWNER",
    "MAIL_HERO_ACCESS_OWNER_ALIASES",
    "TODOFY_ACCESS_OWNER",
    "TODOFY_ACCESS_OWNER_ALIASES",
    "DASHBOARD_ACCESS_OWNER",
    "DASHBOARD_ACCESS_OWNER_ALIASES",
    "LINKS_ACCESS_OWNER",
    "LINKS_ACCESS_OWNER_ALIASES",
    "WATCH_ACCESS_OWNER",
    "WATCH_ACCESS_OWNER_ALIASES",
    "FLEET_ACCESS_OWNER",
    "FLEET_ACCESS_OWNER_ALIASES",
    "MAILSORT_ACCESS_OWNER",
    "MAILSORT_ACCESS_OWNER_ALIASES",
    "RECALL_ACCESS_OWNER",
    "RECALL_ACCESS_OWNER_ALIASES",
    "PERSONAL_MCP_ACCESS_OWNER",
    "PERSONAL_MCP_ACCESS_OWNER_ALIASES",
    "NEWSLETTER_CONSOLE_ACCESS_OWNER",
    "NEWSLETTER_CONSOLE_ACCESS_OWNER_ALIASES",
}
# Personal inputs a deploy job reads from another app's secret: the owner of the links app, the watch app, mailsort
# and recall is the dashboard's owner (one person, the same Access identities), so their deploys read the
# dashboard's secrets (links/README.md "Deploy", watch/README.md "Deploy").
SHARED_SECRETS = {
    "LINKS_ACCESS_OWNER": "DASHBOARD_ACCESS_OWNER",
    "LINKS_ACCESS_OWNER_ALIASES": "DASHBOARD_ACCESS_OWNER_ALIASES",
    "WATCH_ACCESS_OWNER": "DASHBOARD_ACCESS_OWNER",
    "WATCH_ACCESS_OWNER_ALIASES": "DASHBOARD_ACCESS_OWNER_ALIASES",
    "MAILSORT_ACCESS_OWNER": "DASHBOARD_ACCESS_OWNER",
    "MAILSORT_ACCESS_OWNER_ALIASES": "DASHBOARD_ACCESS_OWNER_ALIASES",
    "RECALL_ACCESS_OWNER": "DASHBOARD_ACCESS_OWNER",
    "RECALL_ACCESS_OWNER_ALIASES": "DASHBOARD_ACCESS_OWNER_ALIASES",
    "PERSONAL_MCP_ACCESS_OWNER": "DASHBOARD_ACCESS_OWNER",
    "PERSONAL_MCP_ACCESS_OWNER_ALIASES": "DASHBOARD_ACCESS_OWNER_ALIASES",
    "NEWSLETTER_CONSOLE_ACCESS_OWNER": "DASHBOARD_ACCESS_OWNER",
    "NEWSLETTER_CONSOLE_ACCESS_OWNER_ALIASES": "DASHBOARD_ACCESS_OWNER_ALIASES",
}
# The only GitHub variables CI reads: the operational switches, stated at every deploy (mail-hero AGENTS.md §8).
TOGGLES = {
    "MAIL_HERO_FORCE_SEND_PAUSED",
    "MAIL_HERO_MAINTENANCE_MODE",
    "MAIL_HERO_NATIVE_BACKUP_ENABLED",
    "TODOFY_MAINTENANCE_MODE",
    "TODOFY_PROCESSING_PAUSED",
    "MODEL_ROUTER_MAINTENANCE_MODE",
    "DASHBOARD_CANARY_ENABLED",
    # Home's passkey registration window: closed unless the owner sets the instant it closes (dashboard/docs/setup.md).
    "DASHBOARD_PASSKEY_REGISTRATION_UNTIL",
    # Home's passkey recovery: off unless the owner sets `reset` to register without a registered passkey's proof.
    "DASHBOARD_PASSKEY_RECOVERY",
    # mailsort's ceiling (live, shadow or off): the emergency switch of mailsort/docs/design.md section 10.
    "MAILSORT_MODE",
}
# The single non-toggle CI variable: main's reuse rule (unset means tree, sha is the rollback), read only by
# `releases.py baseline`.
CI_VARIABLE = "CI_REUSE_MODE"
# The former switch for where the private release ran. The Private lane is the only path now, so nothing reads it
# (docs/ci-cd.md, "Private lane").
LANE_VARIABLE = "PRIVATE_LANE"
# Every Worker deploy job: the ci.yml and deploy.yml jobs that call the release recipe to deploy. The shared recipe
# check calls it check_only for many apps and deploys nothing (test_worker_release_workflow covers it).
DEPLOY_JOBS = tuple(
    name
    for name, block in source_jobs(release_source()).items()
    if "uses: ./.github/workflows/worker-release.yml" in block
    and not re.search(r"^      check_only: true$", block, re.MULTILINE)
)
# The retired generators' required GitHub variables, still set in production: a revert of the committed-config
# layout needs them (README "Rolling back the committed-config layout"), and nothing may read them now.
LEGACY_VARIABLES = {
    "CLOUDFLARE_ACCOUNT_ID",
    "MAIL_HERO_PUBLIC_HOST",
    "MAIL_HERO_D1_DATABASE_ID",
    "MAIL_HERO_D1_DATABASE_NAME",
    "MAIL_HERO_R2_BUCKET_NAME",
    "MAIL_HERO_BACKUP_BUCKET_NAME",
    "MAIL_HERO_ACCESS_ISSUER",
    "MAIL_HERO_ACCESS_AUDIENCE",
    "MAIL_HERO_WEBHOOK_ALLOWED_HOSTS",
    "MAIL_HERO_INGEST_DAILY_MESSAGE_LIMIT",
    "MAIL_HERO_INGEST_DAILY_BYTE_LIMIT",
    "TODOFY_PUBLIC_HOST",
    "TODOFY_D1_DATABASE_ID",
    "TODOFY_HOOKS_HOSTS",
    "TODOFY_ACCESS_ISSUER",
    "TODOFY_ACCESS_AUDIENCE",
    "DASHBOARD_PUBLIC_HOST",
    "DASHBOARD_ACCESS_ISSUER",
    "DASHBOARD_ACCESS_AUDIENCE",
}


def load(path: str) -> dict:
    return tomllib.loads((REPO / path).read_text())


# Production Workers with a Custom Domain but no tile on 首页, and why.
NO_TILE = {
    "home": "the dashboard itself (dashboard/docs/design-v2.md Q11)",
    "personal-mcp": "private MCP endpoint; monitored under services without a launcher URL",
}


def registry_workers(registry: str) -> dict[str, str]:
    """The dashboard registry's WORKERS rows: script name -> entry id."""
    return dict(re.findall(r"\{ script: '([a-z0-9_-]+)', entry: '([a-z0-9_-]+)'", registry))


def registry_entries(registry: str) -> dict[str, dict]:
    """The dashboard registry's ENTRIES rows (id -> group and url), read from the object literals' own fields: one
    object per `  {` line, fields at four spaces, so comments and nested objects are never read as fields."""
    block = registry.split("const ENTRIES", 1)[1].split("\n];", 1)[0]
    entries = {}
    for row in re.split(r"^  \{$", block, flags=re.MULTILINE)[1:]:
        fields = dict(re.findall(r"^    (id|group|url): (null|'[^']*')", row, re.MULTILINE))
        entries[fields["id"].strip("'")] = {
            "group": fields["group"].strip("'"),
            "url": None if fields["url"] == "null" else fields["url"].strip("'"),
        }
    return entries


def uncommented(path: str) -> str:
    return "\n".join(line for line in (REPO / path).read_text().splitlines() if not line.lstrip().startswith("#"))


def tracked_files() -> list[str]:
    try:
        output = subprocess.run(
            ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            cwd=REPO,
            capture_output=True,
            check=True,
            text=True,
        ).stdout
        return [path for path in output.split("\0") if path]
    except (OSError, subprocess.CalledProcessError):
        return [path.relative_to(REPO).as_posix() for path in REPO.rglob("*") if path.is_file()]


def wrapper_mode(call: str) -> str:
    """The `deploy-vars-inputs` mode of a wrapper call: "exec" / "secrets" (Mail Hero, dashboard, links, ...); "core" /
    "gateway" for Todofy's `exec core` / `exec gateway`, and "secrets_core" / "secrets_gateway" for its `secrets`."""
    words = call.split()
    return words[-1] if words[0] == "exec" else "_".join(words)


def markers(wrapper: str) -> dict[str, list[str]]:
    """The wrapper's `deploy-vars-inputs <mode>: NAMES` lines, by mode (a mode may take several lines)."""
    found: dict[str, list[str]] = {}
    for mode, names in re.findall(
        r"^(?:#|//) deploy-vars-inputs (\w+): (.+)$", (REPO / wrapper).read_text(), re.MULTILINE
    ):
        found.setdefault(mode, []).extend(names.split())
    return found


# The shared deploy-vars core: a wrapper that imports it declares its inputs and takes the core's rules and refusals.
WRAPPER_CORE = "tools/cloud-config/worker-deploy.mjs"


def wrapper_rules(wrapper: str) -> str:
    """The text holding a wrapper's owner rules and refusals: the wrapper's own, or the core's when it imports it."""
    text = (REPO / wrapper).read_text()
    return (REPO / WRAPPER_CORE).read_text() if f"/{WRAPPER_CORE}'" in text else text


# wrangler options that take a value (the value may be the next token): skipped to find the command.
WRANGLER_VALUE_OPTIONS = {"-c", "--config", "-e", "--env", "--cwd", "--env-file"}


def wrangler_commands(line: str) -> list[str]:
    """The command of each wrangler call on a shell line ("deploy", "versions upload", "d1", ...), found by
    skipping global options before it: `wrangler --config x deploy`, `wrangler@4.141.0 deploy`, `pywrangler
    -c x deploy` all name "deploy"."""
    found = []
    tokens = line.replace("\\\n", " ").split()
    for index, token in enumerate(tokens):
        if not re.fullmatch(r"(?:\S*/)?(?:py)?wrangler(?:@\S+)?", token):
            continue
        rest = tokens[index + 1 :]
        position = 0
        while position < len(rest) and rest[position].startswith("-"):
            option = rest[position]
            position += 2 if option in WRANGLER_VALUE_OPTIONS else 1
        if position < len(rest):
            command = rest[position]
            if command == "versions" and position + 1 < len(rest):
                command = f"versions {rest[position + 1]}"
            found.append(command)
    return found


def workflow_jobs() -> dict[str, str]:
    text = effective_ci()
    body = text.split("\njobs:\n", 1)[1]
    parts = re.split(r"^  ([a-z0-9-]+):\n", body, flags=re.MULTILINE)
    return dict(zip(parts[1::2], parts[2::2], strict=True))


def job_environment(job: str) -> dict[str, str]:
    return dict(re.findall(r"^      ([A-Z0-9_]+): ?(.*)$", job.split("    steps:\n", 1)[0], re.MULTILINE))


def steps(job: str) -> list[dict]:
    """Each step of a job: its name, env (NAME -> raw value) and run script."""
    found = []
    for chunk in re.split(r"^      - ", job, flags=re.MULTILINE)[1:]:
        lines = ("      - " + chunk).splitlines()
        env: dict[str, str] = {}
        step: dict[str, str | dict[str, str]] = {"name": "", "env": env, "run": "", "working-directory": ""}
        index = 0
        while index < len(lines):
            line = lines[index]
            key = re.match(r"^(?:      - |        )([a-z-]+):(.*)$", line)
            index += 1
            if not key:
                continue
            name, rest = key.group(1), key.group(2).strip()
            block = []
            while index < len(lines) and (lines[index].startswith("          ") or not lines[index].strip()):
                block.append(lines[index])
                index += 1
            if name == "name":
                step["name"] = rest
            elif name == "working-directory":
                step["working-directory"] = rest
            elif name == "env":
                for entry in block:
                    match = re.match(r"^          ([A-Z0-9_]+): ?(.*)$", entry)
                    if match:
                        env[match.group(1)] = match.group(2).strip()
            elif name == "run":
                step["run"] = rest if rest not in ("|", ">") else "\n".join(entry[10:] for entry in block)
        found.append(step)
    return found


def needs(job: str) -> list[str]:
    """The jobs a job block needs (`needs: x` or `needs: [x, y]`)."""
    match = re.search(r"^    needs: (?:\[(.*)\]|(\S+))$", job, re.MULTILINE)
    if not match:
        return []
    return [name.strip() for name in (match.group(1) or match.group(2)).split(",")]


# The wrangler commands a check job may run: each works without a Cloudflare account (`deploy` only with --dry-run,
# which bundles without a request; `dev` and `types` stay local). Anything else (a real deploy, `versions upload`,
# `secret`, `d1`, `r2` or `kv` against the account) belongs in a deploy job.
CHECK_JOB_WRANGLER = {"deploy", "dev", "types"}


def production_reach(block: str) -> list[str]:
    """How a job block (or the workflow's top level) could reach production; empty when it cannot. A `${{ }}`
    expression that names the secrets context, `secrets:` passed to a called workflow, a deployment environment
    (whose secrets the job would get), a wrangler command outside CHECK_JOB_WRANGLER, a `wrangler deploy` without
    --dry-run, or a wrangler call with --remote."""
    found = []
    if any(re.search(r"\bsecrets\b", expression) for expression in re.findall(r"\$\{\{(.*?)\}\}", block)):
        found.append("reads a secret")
    if re.search(r"^ +secrets:", block, re.MULTILINE):
        found.append("passes secrets to a called workflow")
    if re.search(r"^ +environment:", block, re.MULTILINE):
        found.append("runs in a deployment environment")
    for step in steps(block):
        for line in step["run"].replace("\\\n", " ").splitlines():
            commands = wrangler_commands(line)
            for command in commands:
                if command not in CHECK_JOB_WRANGLER:
                    found.append(f"runs `wrangler {command}`")
                elif command == "deploy" and not re.search(r"(?<!\S)--dry-run(?:=true)?(?!\S)", line):
                    found.append("runs `wrangler deploy` without --dry-run")
            if commands and re.search(r"(?<!\S)--remote(?:=|(?!\S))", line):
                found.append("runs wrangler with --remote")
    return found


class Files(unittest.TestCase):
    def test_only_the_known_wrangler_configs_exist(self):
        """One wrangler.toml per Worker, in the folder that names it, plus the runtime-test configs. A stray
        config (a wrangler.json[c] anywhere, or one at the repo root) would win wrangler's walk-up discovery."""
        configs = {
            path
            for path in tracked_files()
            if re.fullmatch(r"wrangler[^/]*\.(toml|json|jsonc)", path.rsplit("/", 1)[-1])
            and "node_modules/" not in path
        }
        self.assertEqual(configs, set(PRODUCTION.values()) | set(UNDEPLOYED.values()) | TEST_CONFIGS)
        for path in PRODUCTION.values():
            self.assertEqual(path.rsplit("/", 1)[-1], "wrangler.toml", path)

    def test_every_config_is_top_level_only(self):
        for path in [*PRODUCTION.values(), *UNDEPLOYED.values(), *sorted(TEST_CONFIGS)]:
            with self.subTest(path=path):
                config = load(path)
                self.assertNotIn("env", config)
                self.assertNotIn("keep_vars", config)

    def test_test_configs_and_runtime_tests_match_production_compatibility(self):
        """Every test wrangler config and runtime test source literal must match its owning Worker's production
        compatibility_date and compatibility_flags (rule WRANGLER), so toolchain upgrades never leave tests behind."""
        owners = sorted(
            (
                (path.rsplit("/", 1)[0] + "/", worker, load(path))
                for worker, path in {**PRODUCTION, **UNDEPLOYED}.items()
            ),
            key=lambda item: len(item[0]),
            reverse=True,
        )

        def owner_for(rel_path: str) -> tuple[str, dict] | None:
            for prefix, worker, config in owners:
                if rel_path.startswith(prefix):
                    return worker, config
            return None

        for path in sorted(TEST_CONFIGS):
            owner = owner_for(path)
            self.assertIsNotNone(owner, path)
            assert owner is not None
            worker, prod = owner
            test_cfg = load(path)
            with self.subTest(path=path, worker=worker):
                self.assertEqual(test_cfg.get("compatibility_date"), prod["compatibility_date"])
                self.assertEqual(
                    list(test_cfg.get("compatibility_flags", [])),
                    list(prod.get("compatibility_flags", [])),
                )

        date_re = re.compile(
            r"""(?:compatibilityDate|["']?compatibility_date["']?)"""
            r"""\s*(?::|(?<![=!<>])=(?!=))\s*['"](\d{4}-\d{2}-\d{2})['"]"""
        )
        flags_re = re.compile(
            r"""(?:compatibilityFlags|["']?compatibility_flags["']?)"""
            r"""\s*(?::|(?<![=!<>])=(?!=))\s*\[([^\]]*)\]"""
        )
        quoted_re = re.compile(r"""['"]([^'"]+)['"]""")
        seen_workers: set[str] = set()
        for rel_path in tracked_files():
            if "node_modules/" in rel_path or not rel_path.endswith((".ts", ".mts", ".mjs", ".js", ".py")):
                continue
            if "/test/" not in rel_path and "/tests/" not in rel_path:
                continue
            owner = owner_for(rel_path)
            if owner is None:
                continue
            worker, prod = owner
            expected_date = prod["compatibility_date"]
            expected_flags = list(prod.get("compatibility_flags", []))
            text = (REPO / rel_path).read_text(encoding="utf-8", errors="ignore")
            for match in date_re.finditer(text):
                seen_workers.add(worker)
                with self.subTest(path=rel_path, worker=worker, kind="compatibility_date"):
                    self.assertEqual(match.group(1), expected_date)
            for match in flags_re.finditer(text):
                flags = quoted_re.findall(match.group(1))
                with self.subTest(path=rel_path, worker=worker, kind="compatibility_flags"):
                    self.assertEqual(flags, expected_flags)
        self.assertLessEqual(
            {
                "fleet",
                "mail-hero",
                "model-router",
                "newsletter-console",
                "personal-mcp",
                "tasks",
                "todofy",
                "todofy-core",
                "watch",
            },
            seen_workers,
        )

    def test_the_production_configs_name_their_workers_on_one_account(self):
        accounts = set()
        for name, path in PRODUCTION.items():
            with self.subTest(path=path):
                config = load(path)
                self.assertEqual(config["name"], name)
                self.assertRegex(config["account_id"], r"^[a-f0-9]{32}$")
                accounts.add(config["account_id"])
                self.assertFalse([var for var in config.get("vars", {}) if var.startswith("DEV_")])
                self.assertIs(config.get("preview_urls"), False)
        self.assertEqual(len(accounts), 1)

    def test_no_personal_value_switch_or_build_is_committed(self):
        """Personal values, switches and the build come from the deploy only; no address is ever committed."""
        for app, (wrapper, _, workers) in WRAPPERS.items():
            injected_sources = {name for names in markers(wrapper).values() for name in names}
            self.assertTrue(injected_sources, app)
            for worker in workers:
                path = PRODUCTION[worker]
                with self.subTest(path=path):
                    names = set(load(path).get("vars", {}))
                    self.assertFalse(names & PERSONAL_VARS)
                    self.assertFalse(
                        names
                        & {
                            "BUILD_SHA",
                            "BUILD_TREE",
                            "MAINTENANCE_MODE",
                            "FORCE_SEND_PAUSED",
                            "PROCESSING_PAUSED",
                            "FORCE_PAUSE_TODOIST",
                            "REMINDER_ENABLED",
                            "CANARY_ENABLED",
                        }
                    )
                    self.assertNotIn("@", uncommented(path))

    def test_dev_only_settings_never_reach_a_deploy(self):
        """DEV_* settings are local development and test switches (the loopback login bypass DEV_AUTH_BYPASS, the
        dashboard's pinned request clock DEV_NOW): no production config commits one, no deploy job sets or passes one,
        and no deploy-vars wrapper injects or uploads one, so no deploy can switch one on."""
        dev = re.compile(r"\bDEV_[A-Z0-9_]+")
        for path in PRODUCTION.values():
            with self.subTest(path=path):
                self.assertEqual(dev.findall(uncommented(path)), [])
        jobs = workflow_jobs()
        for job in DEPLOY_JOBS:
            with self.subTest(job=job):
                self.assertEqual(dev.findall(jobs[job]), [])
        for wrapper in [*(wrapper for wrapper, _, _ in WRAPPERS.values()), WRAPPER_CORE]:
            with self.subTest(wrapper=wrapper):
                self.assertEqual(dev.findall((REPO / wrapper).read_text()), [])

    def test_cross_worker_bindings_name_existing_workers(self):
        gateway = load(PRODUCTION["todofy"])
        [binding] = gateway["durable_objects"]["bindings"]
        self.assertIn(binding["script_name"], PRODUCTION)
        self.assertEqual(binding["script_name"], "todofy-core")
        # Home reaches every app through its Ops entrypoint and the website relay also through its WebsiteSync, and
        # Storage also through BackupObjects for its own backup's second copy. It creates no task in Tasks, so no
        # binding reaches Tasks' TaskInbox.
        for service in load(PRODUCTION["home"])["services"]:
            with self.subTest(worker="home", service=service["binding"]):
                self.assertIn(service["service"], PRODUCTION)
                # A VPS app's status is Fleet's one VpsOps, told the app by the binding's props.
                vps = service["service"] == "fleet" and service["binding"] != "FLEET"
                expected = (
                    "VpsOps"
                    if vps
                    else {"WEBSITE_SYNC": "WebsiteSync", "BACKUP_COPIES": "BackupObjects"}.get(
                        service["binding"], "Ops"
                    )
                )
                self.assertEqual(service["entrypoint"], expected)
                if vps:
                    self.assertEqual(set(service["props"]), {"app"})
                if expected == "WebsiteSync":
                    self.assertEqual(service["service"], "ziyixi-notion-publish")
        # The watch app parses untrusted pages: it reaches Tasks only through the create-only TaskInbox, bound to its
        # own source, never through TasksApi or Ops (until 2026-10-21 it bound Todofy's Intents, now deleted), and
        # Storage only through BackupObjects for its backup's second copy; Home only through the read-only ShellApps.
        self.assertEqual(
            load(PRODUCTION["watch"])["services"],
            [
                {"binding": "TASKS", "service": "tasks", "entrypoint": "TaskInbox", "props": {"source": "watch"}},
                {
                    "binding": "BACKUP_COPIES",
                    "service": "storage",
                    "entrypoint": "BackupObjects",
                    "props": {"app": "watch", "namespace": "watch-copies"},
                },
                SHELL_APPS,
            ],
        )

    def test_only_personal_mcp_binds_homes_ops_entrypoints(self):
        """Home's OpsAgentApi takes its role only from a binding's props (dashboard/docs/design.md section 16): only
        Personal MCP binds it, at most once per role, with props `role` agent or owner and nothing else. OpsReportApi
        takes the reporting app's name the same way and is bound only in a private app's own configuration: no config
        here binds it. Personal MCP binds it once for each of its two operations connections."""
        configs = {path: load(path) for path in [*PRODUCTION.values(), *UNDEPLOYED.values(), *sorted(TEST_CONFIGS)]}
        self.assertEqual(ops_entrypoint_findings(configs, PRODUCTION["personal-mcp"]), [])
        mcp = PRODUCTION["personal-mcp"]
        agent = {
            "binding": "HOME_OPS_AGENT",
            "service": "home",
            "entrypoint": "OpsAgentApi",
            "props": {"role": "agent"},
        }
        owner = {**agent, "binding": "HOME_OPS_OWNER", "props": {"role": "owner"}}
        self.assertEqual(
            [service for service in configs[mcp]["services"] if service.get("entrypoint") == "OpsAgentApi"],
            [agent, owner],
        )
        self.assertEqual(ops_entrypoint_findings({mcp: {"services": [agent, owner]}}, mcp), [])
        self.assertEqual(
            ops_entrypoint_findings({"watch/wrangler.toml": {"services": [agent]}}, mcp),
            ["watch/wrangler.toml HOME_OPS_AGENT: not Personal MCP"],
        )
        self.assertEqual(
            ops_entrypoint_findings({mcp: {"services": [agent, {**owner, "props": {"role": "agent"}}]}}, mcp),
            [f"{mcp}: role agent bound twice"],
        )
        for props in ({"role": "admin"}, {}, {"role": "agent", "app": "synthetic"}, None):
            bad = {key: value for key, value in {**agent, "props": props}.items() if value is not None}
            self.assertEqual(
                ops_entrypoint_findings({mcp: {"services": [bad]}}, mcp),
                [f"{mcp} HOME_OPS_AGENT: props must be exactly role agent or owner"],
            )
        self.assertEqual(
            ops_entrypoint_findings({mcp: {"services": [{**agent, "service": "home-copy"}]}}, mcp),
            [f"{mcp} HOME_OPS_AGENT: not Home's"],
        )
        report = {
            "binding": "HOME_REPORT",
            "service": "home",
            "entrypoint": "OpsReportApi",
            "props": {"app": "synthetic"},
        }
        self.assertEqual(
            ops_entrypoint_findings({mcp: {"services": [report]}}, mcp),
            [f"{mcp} HOME_REPORT: OpsReportApi is bound only privately"],
        )

    def test_only_home_binds_its_durable_object_and_the_apps_ops_entrypoints(self):
        """HomeState's RPC takes the role and the clock as arguments, and an app's Ops entrypoint runs a catalog
        operation for its caller (dashboard/docs/design.md section 16): no config but Home's binds HomeState, any class
        of Home's script, or an `Ops` entrypoint."""
        configs = {path: load(path) for path in [*PRODUCTION.values(), *UNDEPLOYED.values(), *sorted(TEST_CONFIGS)]}
        home = PRODUCTION["home"]
        self.assertEqual(home_only_findings(configs, home), [])
        state = {"name": "HOME", "class_name": "HomeState", "script_name": "home"}
        self.assertEqual(
            home_only_findings({"watch/wrangler.toml": {"durable_objects": {"bindings": [state]}}}, home),
            ["watch/wrangler.toml HOME: binds Home's Durable Object"],
        )
        other = {"name": "HOME_OTHER", "class_name": "SyntheticState", "script_name": "home"}
        self.assertEqual(
            home_only_findings({"storage/wrangler.toml": {"durable_objects": {"bindings": [other]}}}, home),
            ["storage/wrangler.toml HOME_OTHER: binds Home's Durable Object"],
        )
        ops = {"binding": "STORAGE", "service": "storage", "entrypoint": "Ops"}
        self.assertEqual(
            home_only_findings({"tasks/wrangler.toml": {"services": [ops]}}, home),
            ["tasks/wrangler.toml STORAGE: binds an app's Ops entrypoint, which only Home calls"],
        )
        self.assertEqual(
            home_only_findings(
                {
                    home: {
                        "services": [ops],
                        "durable_objects": {"bindings": [{"name": "HOME", "class_name": "HomeState"}]},
                    }
                },
                home,
            ),
            [],
        )

    def test_private_workers_bind_only_their_own_report_to_home(self):
        """A private Worker's config is outside this repository's catalog: private-check.yml runs ops_bindings.py over
        the pinned private checkout. It may bind Home's OpsReportApi once, with props `app` exactly its own Worker's
        name, and nothing only Home or Personal MCP binds; the run prints no finding."""
        report = {
            "binding": "HOME_REPORT",
            "service": "home",
            "entrypoint": "OpsReportApi",
            "props": {"app": "synthetic-reserved"},
        }
        own = {
            "name": "synthetic-reserved",
            "services": [report, {"binding": "HOME", "service": "home", "entrypoint": "HomeApi"}],
        }
        self.assertEqual(private_findings({"synthetic/wrangler.toml": own}), [])
        cases = [
            (
                {**own, "services": [{**report, "props": {"app": "synthetic-other"}}]},
                "props must be exactly app, its own Worker's name",
            ),
            (
                {**own, "services": [{**report, "props": {"app": "synthetic-reserved", "role": "owner"}}]},
                "props must be exactly app, its own Worker's name",
            ),
            ({**own, "services": [{**report, "service": "home-copy"}]}, "not Home's"),
            (
                {
                    **own,
                    "services": [
                        {
                            "binding": "HOME_OPS_AGENT",
                            "service": "home",
                            "entrypoint": "OpsAgentApi",
                            "props": {"role": "owner"},
                        }
                    ],
                },
                "OpsAgentApi is Personal MCP's alone",
            ),
            (
                {
                    **own,
                    "durable_objects": {
                        "bindings": [{"name": "HOME", "class_name": "HomeState", "script_name": "home"}]
                    },
                },
                "binds Home's Durable Object",
            ),
            (
                {**own, "services": [{"binding": "STORAGE", "service": "storage", "entrypoint": "Ops"}]},
                "binds an app's Ops entrypoint, which only Home calls",
            ),
        ]
        for config, finding in cases:
            with self.subTest(finding=finding):
                found = private_findings({"synthetic/wrangler.toml": config})
                self.assertEqual(len(found), 1, found)
                self.assertTrue(found[0].endswith(finding), found)
        self.assertEqual(
            private_findings({"synthetic/wrangler.toml": {**own, "services": [report, report]}}),
            ["synthetic/wrangler.toml: OpsReportApi bound more than once"],
        )
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "app").mkdir()
            (root / "app" / "wrangler.toml").write_text(
                'name = "synthetic-reserved"\n[[services]]\nbinding = "HOME_REPORT"\nservice = "home"\n'
                'entrypoint = "OpsReportApi"\nprops = { app = "synthetic-reserved" }\n'
            )
            (root / "app" / "node_modules").mkdir()
            (root / "app" / "node_modules" / "wrangler.toml").write_text("not toml [")
            self.assertEqual(sorted(private_configs(root)), ["app/wrangler.toml"])
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.assertEqual(ops_bindings_main(["--private", str(root)]), 0)
            self.assertEqual(output.getvalue(), "")
            (root / "rogue").mkdir()
            (root / "rogue" / "wrangler.toml").write_text(
                'name = "rogue"\n[[services]]\nbinding = "SYNTHETIC_SECRET_NAME"\nservice = "home"\n'
                'entrypoint = "OpsAgentApi"\nprops = { role = "owner" }\n'
            )
            (root / "broken").mkdir()
            (root / "broken" / "wrangler.test.toml").write_text("not toml [")
            self.assertEqual(
                sorted(private_configs(root)),
                ["app/wrangler.toml", "broken/wrangler.test.toml (unreadable)", "rogue/wrangler.toml"],
            )
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.assertEqual(ops_bindings_main(["--private", str(root)]), 1)
            # The log names no file and no binding: only that the rule is broken.
            self.assertEqual(output.getvalue(), "::error::PRIVATE_OPS_BINDINGS_INVALID\n")

    def test_private_workers_bind_only_their_own_objects_and_the_listed_public_entrypoints(self):
        """A private config's whole binding surface (ops_bindings.surface_findings, run by private-check.yml): its own
        Durable Objects, buckets no public app owns, other private Workers with any props, and of the public Workers
        only the listed entrypoints with their exact props. Any other binding kind is a finding."""
        surface = PublicSurface(
            workers=frozenset({"home", "storage", "model-router", "tasks", "personal-mcp"}),
            buckets=frozenset({"synthetic-public-bucket"}),
            backup_pairs=frozenset({("synthetic-backup", "synthetic-backup-copies")}),
        )
        own = {
            "name": "synthetic-a",
            "main": "src/index.ts",
            "vars": {"PUBLIC_HOST": "synthetic.example.invalid"},
            "r2_buckets": [{"binding": "DATA", "bucket_name": "synthetic-private-bucket"}],
            "durable_objects": {"bindings": [{"name": "STATE", "class_name": "SyntheticState"}]},
            "services": [
                {
                    "binding": "MODEL",
                    "service": "model-router",
                    "entrypoint": "Inference",
                    "props": {"app": "private-app"},
                },
                {
                    "binding": "JOBS",
                    "service": "model-router",
                    "entrypoint": "Inference",
                    "props": {"app": "private-jobs"},
                },
                {"binding": "HOME", "service": "home", "entrypoint": "HomeApi"},
                {"binding": "REPORT", "service": "home", "entrypoint": "OpsReportApi", "props": {"app": "synthetic-a"}},
                {"binding": "TASKS", "service": "tasks", "entrypoint": "TaskInbox", "props": {"source": "private-app"}},
                {
                    "binding": "BRIDGE",
                    "service": "personal-mcp",
                    "entrypoint": "PrivateActionBridge",
                    "props": {"source": "private-app"},
                },
                {
                    "binding": "COPIES",
                    "service": "storage",
                    "entrypoint": "BackupObjects",
                    "props": {"app": "synthetic-backup", "namespace": "synthetic-backup-copies"},
                },
                # Another private Worker: its own entrypoint and props are the private repository's matter.
                {"binding": "OTHER", "service": "synthetic-b", "entrypoint": "AnyApi", "props": {"source": "any"}},
            ],
        }
        other = {"name": "synthetic-b"}
        configs = {"a/wrangler.toml": own, "b/wrangler.toml": other}
        self.assertEqual(surface_findings(configs, surface), [])

        def service(**changes):
            return {**own, "services": [{"binding": "SYNTHETIC_NAME", **changes}]}

        cases = [
            ({**own, "d1_databases": [{"binding": "DB", "database_id": "synthetic"}]}, "a binding kind"),
            ({**own, "kv_namespaces": [{"binding": "KV", "id": "synthetic"}]}, "a binding kind"),
            ({**own, "unsafe": {"bindings": []}}, "a binding kind"),
            ({**own, "env": {"staging": {}}}, "a binding kind"),
            ({"name": "storage"}, "name missing or a public Worker's"),
            ({"main": "src/index.ts"}, "name missing or a public Worker's"),
            (
                {**own, "r2_buckets": [{"binding": "DATA", "bucket_name": "synthetic-public-bucket"}]},
                "a public app's bucket",
            ),
            (
                {
                    **own,
                    "r2_buckets": [
                        {"binding": "DATA", "bucket_name": "x", "preview_bucket_name": "synthetic-public-bucket"}
                    ],
                },
                "a public app's bucket",
            ),
            (
                {**own, "durable_objects": {"bindings": [{"name": "S", "class_name": "C", "script_name": "tasks"}]}},
                "another Worker's Durable Object",
            ),
            (service(service="model-router", entrypoint="Inference", props={"app": "todofy"}), "props are not"),
            (
                service(service="model-router", entrypoint="Inference", props={"app": "private-app", "x": 1}),
                "props are not",
            ),
            (service(service="model-router", entrypoint="Inference"), "props are not"),
            (service(service="model-router"), "not a private Worker or an allowed public entrypoint"),
            (service(service="tasks", entrypoint="TasksApi"), "not a private Worker or an allowed public entrypoint"),
            (service(service="tasks", entrypoint="TaskInbox", props={"source": "watch"}), "props are not"),
            (
                service(service="personal-mcp", entrypoint="PrivateActionBridge", props={"source": "home"}),
                "props are not",
            ),
            (service(service="home", entrypoint="HomeApi", props={"role": "owner"}), "props are not"),
            (service(service="home", entrypoint="OpsReportApi", props={"app": "synthetic-b"}), "props are not"),
            (
                service(
                    service="storage",
                    entrypoint="BackupObjects",
                    props={"app": "personal-mcp", "namespace": "personal-mcp-copies"},
                ),
                "props are not",
            ),
            (
                service(service="mail-hero", entrypoint="MailApi"),
                "not a private Worker or an allowed public entrypoint",
            ),
            (service(service="home", entrypoint="OpsAgentApi", props={"role": "owner"}), "not a private Worker"),
        ]
        for config, finding in cases:
            with self.subTest(finding=finding, config=config.get("services", config.get("name"))):
                found = surface_findings({"a/wrangler.toml": config, "b/wrangler.toml": other}, surface)
                self.assertEqual(len(found), 1, found)
                self.assertIn(finding, found[0])
        # A private Worker named like a public one is no private target.
        clash = {"name": "storage", "services": []}
        found = surface_findings(
            {"a/wrangler.toml": service(service="storage", entrypoint="Internal"), "c/wrangler.toml": clash}, surface
        )
        self.assertEqual(len(found), 2, found)

    def test_the_private_surface_reads_the_public_side_and_holds_for_the_callers_the_apps_accept(self):
        """public_surface reads this repository: every production Worker's name and bucket, infra's buckets, and the
        BackupObjects pairs no public config binds. The private callers it lists are the ones the apps accept."""
        surface = public_surface()
        self.assertEqual(surface.workers, frozenset(load(PRODUCTION[worker])["name"] for worker in PRODUCTION))
        for worker in PRODUCTION:
            for bucket in load(PRODUCTION[worker]).get("r2_buckets", []):
                self.assertIn(bucket["bucket_name"], surface.buckets)
        self.assertIn("infra-state", surface.buckets)
        callers = json.loads(load(PRODUCTION["storage"])["vars"]["BACKUP_OBJECT_CALLERS"])
        self.assertTrue(surface.backup_pairs)
        for app, namespace in surface.backup_pairs:
            self.assertEqual(callers[app], namespace)
            for worker in PRODUCTION:
                for service in load(PRODUCTION[worker]).get("services", []):
                    self.assertNotEqual(service.get("props"), {"app": app, "namespace": namespace})
        catalog = (REPO / "model-router/worker/src/catalog.ts").read_text()
        constants = dict(re.findall(r"^(?:export )?const (PRIVATE_\w+_APP) = '([a-z-]+)';", catalog, re.MULTILINE))
        self.assertEqual(sorted(constants.values()), sorted(PRIVATE_INFERENCE_APPS))
        callers_block = re.search(r"const PRIVATE_CALLERS[^=]*= \{(.*?)\n\};", catalog, re.DOTALL).group(1)
        self.assertEqual(
            sorted(re.findall(r"^  \[(PRIVATE_\w+_APP)\]:", callers_block, re.MULTILINE)), sorted(constants)
        )
        inbox = (REPO / "tasks/worker/src/inbox.ts").read_text()
        self.assertIn(f"'{PRIVATE_SOURCE}'", re.search(r"const SOURCES = \[([^\]]*)\]", inbox).group(1))
        bridge = (REPO / "personal-mcp/worker/src/private-actions.ts").read_text()
        self.assertIn(f"PRIVATE_ACTION_SOURCES = ['{PRIVATE_SOURCE}'] as const", bridge)

    def test_the_worker_bindings_contracts_premises_hold(self):
        """contracts/worker-bindings-v1 proves that no call a private Worker makes carries a public Worker's name,
        spends a public caller's model budget or writes a public application's backups, on premises it names
        (`Premises`): no private caller, private source or free backup pair is a public Worker's name, and Model
        Router, Storage, Tasks, Personal MCP and Home are public Workers."""
        surface = public_surface()
        for name in PRIVATE_INFERENCE_APPS:
            self.assertNotIn(name, surface.workers)
        self.assertNotIn(PRIVATE_SOURCE, surface.workers)
        for app, _ in surface.backup_pairs:
            self.assertNotIn(app, surface.workers)
        self.assertLessEqual({"model-router", "storage", "tasks", "personal-mcp", "home"}, surface.workers)

    def test_backup_copies_reach_storage_only_through_the_allowlisted_props(self):
        """Storage's BackupObjects (storage/README.md "BackupObjects") serves the props {app, namespace} that its
        BACKUP_OBJECT_CALLERS names, nothing else: every binding of it is BACKUP_COPIES with exactly the app's own id
        and `<app>-copies`, and the allowlist names exactly the bound apps, each with that namespace. Todofy's copy runs
        in its core Worker, todofy-core, under the app's id. One more pair belongs to a private application, whose
        config is not in this repository; its name is generic like everything public about it."""
        app_of = {"todofy-core": "todofy"}
        bound = {}
        for worker, path in PRODUCTION.items():
            for service in load(path).get("services", []):
                if service.get("entrypoint") != "BackupObjects":
                    continue
                with self.subTest(worker=worker):
                    app = app_of.get(worker, worker)
                    self.assertEqual(service["service"], "storage")
                    self.assertEqual(service["binding"], "BACKUP_COPIES")
                    self.assertEqual(set(service["props"]), {"app", "namespace"})
                    self.assertEqual(service["props"]["app"], app)
                    self.assertEqual(service["props"]["namespace"], app + "-copies")
                    bound[service["props"]["app"]] = service["props"]["namespace"]
        # Which apps copy is each app's own [platform.second_copy] (tools/service-catalog/completeness.py checks it, and
        # catalog.py generates the allowlist from it); here only that the allowlist and the bindings agree.
        self.assertTrue(bound)
        allowlist = json.loads(load(PRODUCTION["storage"])["vars"]["BACKUP_OBJECT_CALLERS"])
        self.assertEqual(allowlist.pop("private-backup"), "private-backup-copies")
        self.assertEqual(allowlist, bound)
        # Every public second copy, the KV store's, the VPS's and the code backup's are under rolling retention (owner
        # 2026-12-14): old backups leave by rule through manifest cleanup and the 14-day trash grace period, never by an
        # approval per run. A new app's copy joins the list with it; the private one stays out (no drill proves it).
        self.assertEqual(
            json.loads(load(PRODUCTION["storage"])["vars"]["BACKUP_ROLLING_RETENTION"]),
            sorted([*bound.values(), "code-copies", "kv-copies", "vps-copies"]),
        )

    def test_native_task_bindings_select_the_matching_source_and_access(self):
        tasks = load(PRODUCTION["tasks"])
        core = load(PRODUCTION["todofy-core"])
        gateway = load(PRODUCTION["todofy"])
        # Tasks converts mail through Todofy's Mail entry; Todofy writes and reads no task, and Tasks backs itself up
        # (its second copy through Storage's BackupObjects). Home's ShellApps gives its page the private switcher rows.
        self.assertEqual(
            tasks["services"],
            [
                {"binding": "MAIL", "service": "todofy", "entrypoint": "Mail", "props": {"access": "read-write"}},
                {
                    "binding": "BACKUP_COPIES",
                    "service": "storage",
                    "entrypoint": "BackupObjects",
                    "props": {"app": "tasks", "namespace": "tasks-copies"},
                },
                SHELL_APPS,
            ],
        )
        # The core uses only the authenticated inference boundary, Storage's create-only BackupObjects for its
        # backup's second copy and the notes application's ArchiveDocument for the daily report's copy, which it
        # writes only into Todofy's own archive notebook; native task ownership stays in Tasks.
        self.assertEqual(
            core["services"],
            [
                {
                    "binding": "MODEL_ROUTER",
                    "service": "model-router",
                    "entrypoint": "Inference",
                    "props": {"app": "todofy"},
                },
                {
                    "binding": "BACKUP_COPIES",
                    "service": "storage",
                    "entrypoint": "BackupObjects",
                    "props": {"app": "todofy", "namespace": "todofy-copies"},
                },
                {
                    "binding": "NOTES_ARCHIVE",
                    "service": "notes",
                    "entrypoint": "NotesApi",
                    "props": {"source": "todofy"},
                },
            ],
        )
        # The gateway's bindings (besides Home's read-only ShellApps for its page's switcher) relay the newsletter's
        # notes to the owner's assistant (Personal MCP) and its archive copies to the notes application, which writes
        # them only into the newsletter's own archive notebook.
        self.assertEqual(
            gateway["services"],
            [
                {"binding": "NEWSLETTER_NOTES", "service": "personal-mcp", "entrypoint": "NewsletterBridge"},
                {
                    "binding": "NEWSLETTER_ARCHIVE",
                    "service": "notes",
                    "entrypoint": "NotesApi",
                    "props": {"source": "newsletter"},
                },
                SHELL_APPS,
            ],
        )
        for config in (core, gateway):
            # Tasks is the only task store: no source switch remains.
            self.assertNotIn("TASK_SOURCE", config["vars"])
        # Only the gateway links to a task (/task/<id>); the core writes none since 2026-10-21.
        self.assertNotIn("TASKS_PUBLIC_URL", core["vars"])
        self.assertEqual(gateway["vars"]["TASKS_PUBLIC_URL"], "https://" + tasks["vars"]["PUBLIC_HOST"])


class Undeployed(unittest.TestCase):
    """A config CI only checks: on the shared account, closed to the internet (no workers.dev, no preview URL, no
    route), nothing personal committed, no deploy job, and its wrapper's inputs only ever placeholders in ci.yml.
    A new app starts here, as the links app did until L2 and the watch app until W2."""

    # Worker name -> its deploy wrapper, for every UNDEPLOYED config (none since W2).
    WRAPPER: ClassVar[dict[str, str]] = {}

    def test_every_undeployed_config_names_its_wrapper(self):
        self.assertEqual(set(self.WRAPPER), set(UNDEPLOYED))
        self.assertFalse(set(UNDEPLOYED) & set(PRODUCTION))

    def test_closed_and_on_the_shared_account(self):
        accounts = {load(path)["account_id"] for path in PRODUCTION.values()}
        for name, path in UNDEPLOYED.items():
            with self.subTest(path=path):
                config = load(path)
                self.assertEqual(config["name"], name)
                self.assertNotIn(name, PRODUCTION)
                self.assertEqual({config["account_id"]}, accounts)
                self.assertIs(config.get("workers_dev"), False)
                self.assertIs(config.get("preview_urls"), False)
                self.assertNotIn("routes", config)
                self.assertNotIn("route", config)
                self.assertFalse(
                    [var for var in config.get("vars", {}) if var.startswith("DEV_") or var in PERSONAL_VARS]
                )
                self.assertNotIn("@", uncommented(path))

    def test_no_deploy_job_and_only_placeholder_inputs(self):
        jobs = workflow_jobs()
        for name, wrapper in self.WRAPPER.items():
            app_jobs = {job: block for job, block in jobs.items() if job.startswith(f"{name}-")}
            self.assertEqual(set(app_jobs), {f"{name}-checks"})
            inputs = {
                input_name
                for names in markers(wrapper).values()
                for input_name in names
                if not input_name.startswith("GITHUB_")
            }
            self.assertTrue(inputs)
            seen = set()
            for job_name, job in app_jobs.items():
                self.assertNotRegex(job, r"\$\{\{\s*secrets\.")
                for step in steps(job):
                    for input_name in inputs & set(step["env"]):
                        seen.add(input_name)
                        with self.subTest(job=job_name, step=step["name"], input=input_name):
                            self.assertRegex(
                                step["env"][input_name], r"^(''|[a-z.-]*@([a-z-]+\.)*example\.com|'0{64}')$"
                            )
                    for line in step["run"].replace("\\\n", " ").splitlines():
                        if "deploy" in wrangler_commands(line):
                            self.assertIn("--dry-run", line)
            self.assertEqual(seen, inputs)


DEV_COMMAND = re.compile(r"\b(?:py)?wrangler(?:@\S+)?\s+dev\b")
PRODUCTION_DEV_CONFIG = re.compile(r"(?:-c|--config)[ =](?:\.\./)?(?:gateway/)?wrangler\.toml\b")
DEV_COMMAND_FILES = re.compile(r"\.(md|json|ts|mjs|toml|py|sh|yml|example)$")


def dev_commands(paths) -> list[tuple[str, str]]:
    """(path, command) for each `wrangler dev` line of a production config, backslash continuations joined.
    Markdown table rows are records of past experiments, not commands."""
    found = []
    for path in paths:
        if path.startswith("website/") or "node_modules/" in path or path.endswith("package-lock.json"):
            continue
        if not DEV_COMMAND_FILES.search(path):
            continue
        try:
            text = (REPO / path).read_text()
        except (OSError, UnicodeDecodeError):
            continue
        for line in re.sub(r"\\\n\s*#?", " ", text).splitlines():
            if line.lstrip().startswith("|"):
                continue
            if DEV_COMMAND.search(line) and PRODUCTION_DEV_CONFIG.search(line):
                found.append((path, line.strip()))
    return found


def assert_dev_commands_pin_their_origin(case: unittest.TestCase, commands) -> None:
    for path, command in commands:
        with case.subTest(path=path, command=command):
            case.assertRegex(command, r"--local-upstream[ =]\S+|--host[ =]\S+")
            case.assertNotIn("--remote", command)


class LocalDev(unittest.TestCase):
    """`wrangler dev` takes a config's first route as every local request's URL unless --local-upstream (or
    --host) names the origin. With the production routes committed, a bare dev command would make the Worker
    see its production host: the loopback / *.localhost DEV_AUTH_BYPASS then refuses (Mail Hero, dashboard)
    and the gateway's host routing matches no local host. Every scripted `wrangler dev` of a production config
    therefore pins the origin; docs_audit.py checks the documented ones, since Markdown is not an input of this
    audit. The website is left out: its Worker has no code that reads the request URL (static assets only)."""

    def commands(self):
        return dev_commands(path for path in tracked_files() if not path.endswith(".md"))

    def test_the_production_configs_with_routes_are_the_ones_dev_runs(self):
        for worker in ("mail-hero", "todofy", "home", "links", "watch"):
            with self.subTest(worker=worker):
                self.assertTrue(load(PRODUCTION[worker]).get("routes"))

    def test_every_dev_command_of_a_production_config_pins_its_origin(self):
        commands = self.commands()
        paths = {path for path, _ in commands}
        # The scripted entry points of each app are all found (the scan still sees them).
        self.assertLessEqual(
            {
                "mail-hero/cloudflare/package.json",
                "dashboard/worker/package.json",
                "links/worker/package.json",
                "watch/worker/package.json",
            },
            paths,
        )
        assert_dev_commands_pin_their_origin(self, commands)


class Hosts(unittest.TestCase):
    """The dashboard's own host, the apps' hosts and the dashboard's links to the apps agree."""

    def setUp(self):
        self.mail_hero = load(PRODUCTION["mail-hero"])["vars"]["PUBLIC_HOST"]
        gateway = load(PRODUCTION["todofy"])["vars"]
        self.todofy = gateway["TODOFY_PUBLIC_HOST"]
        self.hooks = gateway["TODOFY_HOOKS_HOSTS"].split(",")
        self.home = load(PRODUCTION["home"])

    def test_every_custom_domain_belongs_to_one_worker(self):
        owners: dict[str, str] = {}
        for name, path in PRODUCTION.items():
            for route in load(path).get("routes", []):
                with self.subTest(host=route["pattern"]):
                    self.assertNotIn(route["pattern"], owners)
                    owners[route["pattern"]] = name

    def test_the_website_is_exactly_www_and_the_apex(self):
        """The site Worker's Custom Domains are its complete set (every release's `wrangler triggers deploy` replaces
        them), so the list must equal the live state: www (canonical) and the apex, nothing else. No production
        config uses a zone route since the apex redirect Worker and its `ziyixi.science/*` route were retired
        (2026-10-01): every hostname of every Worker is a Custom Domain."""
        self.assertEqual(
            load(PRODUCTION["ziyixi-website"])["routes"],
            [
                {"pattern": "www.ziyixi.science", "custom_domain": True},
                {"pattern": "ziyixi.science", "custom_domain": True},
            ],
        )
        for name, path in PRODUCTION.items():
            for route in load(path).get("routes", []):
                with self.subTest(worker=name, route=route["pattern"]):
                    self.assertEqual(set(route), {"pattern", "custom_domain"})
                    self.assertIs(route["custom_domain"], True)
                    self.assertRegex(route["pattern"], r"^[a-z0-9-]+(\.[a-z0-9-]+)+$")
        self.assertNotIn("ziyixi-apex-redirect", PRODUCTION)

    def test_the_dashboard_host_is_its_own(self):
        host = self.home["vars"]["PUBLIC_HOST"]
        self.assertEqual(self.home["routes"], [{"pattern": host, "custom_domain": True}])
        self.assertNotIn(host, {self.mail_hero, self.todofy, *self.hooks})

    def test_links_is_on_its_one_host(self):
        """L2: the links app's one Custom Domain is its PUBLIC_HOST (the CSRF origin), s.ziyixi.science."""
        links = load(PRODUCTION["links"])
        host = links["vars"]["PUBLIC_HOST"]
        self.assertEqual(host, "s.ziyixi.science")
        self.assertEqual(links["routes"], [{"pattern": host, "custom_domain": True}])

    def test_watch_is_on_its_one_host(self):
        """W2: the watch app's one Custom Domain is its PUBLIC_HOST (the CSRF origin), watch.ziyixi.science."""
        watch = load(PRODUCTION["watch"])
        host = watch["vars"]["PUBLIC_HOST"]
        self.assertEqual(host, "watch.ziyixi.science")
        self.assertEqual(watch["routes"], [{"pattern": host, "custom_domain": True}])

    def test_the_core_links_to_the_gateway_host(self):
        self.assertEqual(load(PRODUCTION["todofy-core"])["vars"]["TODOFY_PUBLIC_HOST"], self.todofy)

    def test_the_dashboard_links_to_the_app_hosts(self):
        """Each app tile opens its Worker's PUBLIC_HOST; the links tile opens the launcher /_/
        (links/docs/design.md)."""
        registry = (REPO / "dashboard" / "worker" / "src" / "registry.ts").read_text()
        urls = dict(re.findall(r"id: '(mail-hero|todofy|links)',[^}]*?url: '([^']+)'", registry, re.DOTALL))
        links = load(PRODUCTION["links"])["vars"]["PUBLIC_HOST"]
        self.assertEqual(
            urls,
            {
                "mail-hero": f"https://{self.mail_hero}/",
                "todofy": f"https://{self.todofy}/",
                "links": f"https://{links}/_/",
            },
        )

    def test_the_dashboard_registers_every_production_worker_and_d1_database(self):
        """Every deployed Worker has a WORKERS row in dashboard/worker/src/registry.ts and every D1 database a resource
        whose match is its database_id, so a new app (links at L2, watch at W2) cannot show up on the
        dashboard as 未登记. An app moves into PRODUCTION when it deploys, and this then fails until the registry names
        it. That it also has a tile is the next test."""
        registry = (REPO / "dashboard" / "worker" / "src" / "registry.ts").read_text()
        scripts = registry_workers(registry)
        identities = (REPO / "dashboard/worker/src/resource-identities.ts").read_text()
        values = dict(re.findall(r'"([^"\n]+)": "([0-9a-f-]+)"', identities))
        aliases = re.findall(r"kind: 'd1',[^}]*?RESOURCE_IDENTITIES\['([^']+)'\]", registry)
        d1 = {values[key] for key in aliases}
        for worker, path in PRODUCTION.items():
            with self.subTest(worker=worker):
                self.assertIn(worker, scripts)
                for database in load(path).get("d1_databases", []):
                    self.assertIn(
                        database["database_id"], d1, f"D1 {database['database_name']} is not a registry resource"
                    )

    def test_every_production_worker_with_a_host_has_a_visible_tile(self):
        """A registered Worker can still be off 首页: the links app was, from L2 until 2026-10-02, under a hidden entry
        with no URL. So every production Worker with a Custom Domain must map, through its WORKERS row, to an ENTRIES
        row in a visible group (apps or sites) whose url is on one of that Worker's Custom Domains. A Worker without a
        route (todofy-core, ziyixi-notion-publish) is reached through another and needs no tile of its own."""
        registry = (REPO / "dashboard" / "worker" / "src" / "registry.ts").read_text()
        entries = registry_entries(registry)
        workers = registry_workers(registry)
        for worker, path in PRODUCTION.items():
            hosts = {route["pattern"] for route in load(path).get("routes", [])}
            with self.subTest(worker=worker):
                self.assertIn(worker, workers, f"{worker} has no WORKERS row")
                if worker in NO_TILE:
                    self.assertTrue(hosts, f"{worker} has no Custom Domain, drop its NO_TILE exemption")
                    entry = entries[workers[worker]]
                    self.assertEqual(entry["group"], "services" if worker == "personal-mcp" else "hidden")
                    if worker == "personal-mcp":
                        self.assertIsNone(entry["url"])
                    continue
                if not hosts:
                    continue
                entry = entries[workers[worker]]
                self.assertIn(entry["group"], {"apps", "sites"}, f"{worker} is registered under a hidden entry")
                self.assertIsNotNone(entry["url"], f"{worker}'s entry has no link")
                self.assertIn(re.match(r"https://([^/]+)/", entry["url"]).group(1), hosts)

    def test_the_registry_parser_sees_a_hidden_entry(self):
        """The two tests above read registry.ts with regular expressions; a hidden, link-less entry must parse as such,
        or the tile rule would pass on the very state it exists to catch."""
        sample = """const ENTRIES: readonly EntryDef[] = [
  {
    // A comment with id: 'not-this' and url: 'https://x.ziyixi.science/' inside.
    id: 'links',
    group: 'hidden',
    url: null,
    status: { type: 'none' },
  },
  {
    id: 'watch',
    group: 'apps',
    url: 'https://watch.ziyixi.science/',
  },
];

const WORKERS: readonly WorkerDef[] = [
  { script: 'links', entry: 'links', role: 'x' },
];
"""
        self.assertEqual(
            registry_entries(sample),
            {
                "links": {"group": "hidden", "url": None},
                "watch": {"group": "apps", "url": "https://watch.ziyixi.science/"},
            },
        )
        self.assertEqual(registry_workers(sample), {"links": "links"})


class Workflow(unittest.TestCase):
    def setUp(self):
        self.jobs = workflow_jobs()

    def app_jobs(self, app):
        return {name: block for name, block in self.jobs.items() if name.startswith(f"{app}-")}

    def test_every_wrapper_call_sets_every_input(self):
        """A missing --var deletes that var: each wrapper receives each input through the job or step env, or from an
        earlier step of the job that appends it to $GITHUB_ENV (GITHUB_* come from Actions itself), and each app's
        checks and deploy both call it."""
        exported_pattern = re.compile(
            r"""^printf '([A-Z][A-Z0-9_]*)=%s\\n' "\$[a-z_]+" >> "\$GITHUB_ENV"$""", re.MULTILINE
        )
        for app, (wrapper, pattern, _) in WRAPPERS.items():
            inputs = markers(wrapper)
            calls = 0
            for job_name, job in self.app_jobs(app).items():
                exported: set[str] = set()
                for step in steps(job):
                    for call in re.findall(pattern, step["run"]):
                        mode = wrapper_mode(call)
                        # A mode without inputs has no marker line (Todofy's `secrets core`).
                        needed = {name for name in inputs.get(mode, []) if not name.startswith("GITHUB_")}
                        calls += 1
                        with self.subTest(job=job_name, step=step["name"], call=call):
                            self.assertLessEqual(needed, set(job_environment(job)) | set(step["env"]) | exported)
                    exported |= set(exported_pattern.findall(step["run"]))
            self.assertGreaterEqual(calls, 2, app)

    def test_the_release_job_exports_the_selected_source_tree_before_any_wrapper_runs(self):
        """Tasks' wrapper needs BUILD_SOURCE_TREE; the recipe sets it right after checking out the selected source."""
        self.assertIn("BUILD_SOURCE_TREE", markers(WRAPPERS["tasks"][0])["exec"])
        job = self.jobs["tasks-deploy"]
        names = [step["name"] for step in steps(job)]
        tree = names.index("Read the selected source's code tree")
        self.assertLess(tree, min(index for index, step in enumerate(steps(job)) if "deploy-vars.mjs" in step["run"]))
        self.assertIn('''printf 'BUILD_SOURCE_TREE=%s\\n' "$tree" >> "$GITHUB_ENV"''', steps(job)[tree]["run"])

    def test_every_production_deploy_of_these_apps_runs_through_its_wrapper(self):
        for app in WRAPPERS:
            for job_name, job in self.app_jobs(app).items():
                for step in steps(job):
                    for line in step["run"].replace("\\\n", " ").splitlines():
                        if {"deploy", "versions upload"} & set(wrangler_commands(line)):
                            with self.subTest(job=job_name, line=line.strip()):
                                self.assertRegex(line, r"deploy[-_]vars\.(mjs|py) exec( core| gateway)? -- ")
                                self.assertNotRegex(line, r"--env\b|--keep-vars|--var\b|wrangler\.production")

    def test_the_deploy_detector_sees_every_spelling(self):
        for line in (
            "npx --no-install wrangler deploy --config ../wrangler.toml",
            "npx --no-install wrangler --config ../wrangler.toml deploy",
            "wrangler -c ../wrangler.toml deploy",
            "npm exec -- wrangler@4.141.0 deploy --config=../wrangler.toml",
            "node_modules/.bin/wrangler --env-file x versions upload",
            "uv run pywrangler deploy --config wrangler.toml",
            "uv run pywrangler --config wrangler.toml deploy",
        ):
            with self.subTest(line=line):
                self.assertTrue({"deploy", "versions upload"} & set(wrangler_commands(line)))
        for line in (
            "npx --no-install wrangler d1 migrations apply DB --remote --config ../wrangler.toml",
            "npx --no-install wrangler --config ../wrangler.toml versions list",
            "echo wrangler.toml deploy",
        ):
            with self.subTest(line=line):
                self.assertFalse({"deploy", "versions upload"} & set(wrangler_commands(line)))

    def test_no_job_before_the_deploys_can_reach_production(self):
        """Every branch push runs "Changes", the check jobs and "CI gate" with no environment, and a push to main
        publishes only checked artifacts. Public checks have no secrets; the private check only receives its
        repository-read key. No pre-gate job may deploy or touch the Cloudflare account."""
        self.assertEqual(production_reach(effective_ci().split("\njobs:\n", 1)[0]), [])
        ci = source_jobs(WORKFLOW.read_text())
        before = {
            name: block
            for name, block in self.jobs.items()
            if name in ci and (name == "gate" or "gate" not in needs(block))
        }
        self.assertEqual(
            set(before),
            {
                "changes",
                "private-prep",
                "checks",
                "artifacts",
                "private",
                "gate",
                # The private lane's echo-only Home marker waits for Changes alone and holds nothing.
                "home-lane-marker",
                # A branch push's canceller of its older runs: actions: write alone, no checkout, no secret.
                "supersede",
            },
        )
        for name, block in before.items():
            with self.subTest(job=name):
                self.assertEqual(
                    production_reach(block),
                    ["reads a secret", "passes secrets to a called workflow"] if name == "private" else [],
                )

    def test_the_production_reach_detector(self):
        """production_reach sees each way into production, and not the checks' dry-run with a secrets *file*."""
        dry_run = (
            "        run: |\n"
            "          node ../deploy/deploy-vars.mjs exec -- npx --no-install wrangler deploy --dry-run \\\n"
            '            --config ../wrangler.toml --secrets-file "$RUNNER_TEMP/app-secrets.json"\n'
        )
        job = (
            "    name: App checks\n    needs: changes\n    runs-on: ubuntu-24.04\n    steps:\n"
            "      - name: Dry-run the committed config\n        working-directory: app/worker\n"
            "        env:\n          APP_ACCESS_OWNER: owner@example.com\n" + dry_run
        )
        self.assertEqual(production_reach(job), [])
        self.assertEqual(needs(job), ["changes"])

        def step(command: str) -> str:
            return (
                "      - name: Step\n        run: |\n"
                f"          npx --no-install wrangler {command} -c ../wrangler.toml\n"
            )

        token = "owner@example.com\n          CLOUDFLARE_API_TOKEN: ${{ secrets.CF_API_TOKEN }}"
        environment = "    environment:\n      name: production\n    steps:\n"
        for mutated, expected in (
            (job.replace("owner@example.com", token), "reads a secret"),
            (job.replace("owner@example.com", "${{secrets['APP_ACCESS_OWNER']}}"), "reads a secret"),
            (job.replace("owner@example.com", "${{ toJSON(secrets) }}"), "reads a secret"),
            (job.replace("    steps:\n", environment), "runs in a deployment environment"),
            (job.replace("    steps:\n", "    secrets: inherit\n    steps:\n"), "passes secrets to a called workflow"),
            (job.replace(" --dry-run", ""), "runs `wrangler deploy` without --dry-run"),
            (job.replace(" --dry-run", " --dry-run=false"), "runs `wrangler deploy` without --dry-run"),
            (job + step("versions upload"), "runs `wrangler versions upload`"),
            (job + step("secret put KEY"), "runs `wrangler secret`"),
            (job + step("d1 migrations apply DB --remote"), "runs wrangler with --remote"),
            (job + step("dev --remote"), "runs wrangler with --remote"),
        ):
            with self.subTest(expected=expected, mutated=mutated[-120:]):
                self.assertIn(expected, production_reach(mutated))
        self.assertEqual(needs("    needs: [changes, gate]\n"), ["changes", "gate"])

    def test_personal_values_are_worker_secrets(self):
        """Every personal value (the receive address, the owners' Access identities) reaches
        its Worker as a Worker secret (a wrapper's `secrets` mode, deployed with --secrets-file), never as a --var:
        Wrangler and the Cloudflare dashboard show a plain var's value. Every deploy (and dry-run) that runs `exec` of
        such a wrapper passes exactly the file that the same job's `secrets` call wrote for that Worker."""
        found = set()
        written_pattern = re.compile(r"deploy[-_]vars\.(?:mjs|py) secrets(?: (core|gateway))? (\S+)")
        exec_pattern = re.compile(
            r"deploy[-_]vars\.(?:mjs|py) exec(?: (core|gateway))? -- .*\b(?:py)?wrangler deploy\b"
        )
        for app, (wrapper, _, _) in WRAPPERS.items():
            inputs = markers(wrapper)
            with self.subTest(app=app):
                secret_modes = {mode for mode in inputs if mode == "secrets" or mode.startswith("secrets_")}
                for mode, names in inputs.items():
                    if mode not in secret_modes:
                        self.assertFalse(PERSONAL_INPUTS & set(names), mode)
                personal = PERSONAL_INPUTS & {name for mode in secret_modes for name in inputs[mode]}
                found |= personal
                if not personal:
                    continue
                calls = 0
                for job_name, job in self.app_jobs(app).items():
                    written: dict[str, str] = {}
                    for step in steps(job):
                        for line in step["run"].replace("\\\n", " ").splitlines():
                            if match := written_pattern.search(line):
                                written[match.group(1) or ""] = match.group(2)
                            if match := exec_pattern.search(line):
                                calls += 1
                                with self.subTest(job=job_name, step=step["name"], worker=match.group(1)):
                                    files = re.findall(r"--secrets-file[ =](\S+)", line)
                                    self.assertEqual(files, [written.get(match.group(1) or "")])
                self.assertGreaterEqual(calls, 2)
        self.assertEqual(found, PERSONAL_INPUTS)

    def test_deploy_jobs_restate_every_switch_from_its_variable(self):
        """A deploy step that set a switch to a literal would overwrite the live pause or maintenance state:
        each switch comes from its GitHub variable, directly or through the release job's environment."""
        release_job = workflow_data(REPO / ".github/workflows/worker-release.yml")["jobs"]["release"]
        seen = set()
        for job_name in DEPLOY_JOBS:
            for step in steps(self.jobs[job_name]):
                environment = job_environment(self.jobs[job_name]) | step["env"]
                for name in TOGGLES & set(environment):
                    seen.add(name)
                    with self.subTest(job=job_name, step=step["name"], name=name):
                        if name == "MAILSORT_MODE":
                            value = environment[name]
                            if value == "${{ env.MAILSORT_MODE }}":
                                value = release_job["env"][name]
                            self.assertEqual(
                                value,
                                "${{ inputs.app == 'mailsort' && vars.MAILSORT_MODE || '' }}",
                            )
                        else:
                            self.assertEqual(environment[name], f"${{{{ vars.{name} }}}}")
        self.assertEqual(seen, TOGGLES)

    def test_ci_reads_no_legacy_variable(self):
        # docs_audit.RollbackNote checks that docs/history.md still names each of them for a revert.
        self.assertFalse(LEGACY_VARIABLES & set(re.findall(r"\b(?:vars|env)\.([A-Z0-9_]+)", effective_ci())))
        self.assertFalse(LEGACY_VARIABLES & TOGGLES)

    def test_github_variables_are_only_the_switches(self):
        used = set(re.findall(r"\bvars\.([A-Z0-9_]+)", effective_ci()))
        # CI_REUSE_MODE is CI's own rule for reusing a green branch run, never a Worker var: no deploy reads it.
        self.assertEqual(used, TOGGLES | {"KV_STORE_DEPLOY_ENABLED", "VPS_DEPLOY_ENABLED", CI_VARIABLE})
        self.assertNotIn(CI_VARIABLE, TOGGLES)
        for job_name in DEPLOY_JOBS:
            self.assertNotIn(CI_VARIABLE, self.jobs[job_name])
        # The former private lane switch is no Worker var, and no job or step reads it.
        self.assertNotIn(LANE_VARIABLE, TOGGLES)
        self.assertNotRegex(effective_ci(), r"(?i)\bvars\." + LANE_VARIABLE + r"\b")
        # A repository gate cannot inject private runtime values into a Worker: the Deploy record reads the VPS
        # switches by name (desired.py VPS_SWITCHES) and releases no VPS unit while one is not `true`.
        self.assertIn("VPS_DEPLOY_ENABLED: ${{ vars.VPS_DEPLOY_ENABLED }}", effective_ci())
        self.assertIn("KV_STORE_DEPLOY_ENABLED: ${{ vars.KV_STORE_DEPLOY_ENABLED }}", effective_ci())

    def test_every_workflow_reads_only_reviewed_public_variables(self):
        # Actions prints a step's env, with and run text in the public log with variables substituted and masks only
        # secrets, so a variable read anywhere in a workflow or action is public. Each one here holds a switch or a
        # value that is public by design; anything private (the private release's settings) is a secret.
        reviewed = TOGGLES | {
            "KV_STORE_DEPLOY_ENABLED",
            "VPS_DEPLOY_ENABLED",
            CI_VARIABLE,
            "PERSONAL_CLOUD_AUTO_REPAIR",
            "WEBSITE_BOOTSTRAP_APPROVAL",
            # The credential handoff's HPKE recipient public key (a production environment variable; public by design)
            # and the website's former repository name.
            "VPS_BOOTSTRAP_CERT",
            "WEBSITE_LEGACY_REPOSITORY",
            # Public Ed25519 verifying key for Ops-Fix-Grant commit trailers (private/ops/fix_gate.py).
            "OPS_FIX_GRANT_PUBLIC_KEY",
        }
        sources = sorted([*(REPO / ".github/workflows").glob("*.yml"), *(REPO / ".github/actions").rglob("*.yml")])
        self.assertTrue(sources)
        # (A file name such as deploy-vars.mjs is not a variable.)
        read = {
            match for path in sources for match in re.findall(r"(?<![\w./-])vars\.([A-Za-z_]\w*)", path.read_text())
        }
        self.assertLessEqual(read, reviewed, sorted(read - reviewed))
        # The former private lane switch is read nowhere, under any spelling GitHub accepts for it.
        names = {
            name.upper()
            for path in sources
            for pair in re.findall(r"(?i)\bvars\s*\.\s*([a-z_]\w*)|\bvars\s*\[\s*'([^']*)'\s*\]", path.read_text())
            for name in pair
        }
        self.assertNotIn(LANE_VARIABLE, names)
        self.assertNotIn("toJSON(vars)", "".join(path.read_text() for path in sources))

    def test_personal_values_come_only_from_secrets_or_placeholders(self):
        for job_name, job in self.jobs.items():
            for step in steps(job):
                for name in PERSONAL_INPUTS & set(step["env"]):
                    value = step["env"][name]
                    with self.subTest(job=job_name, step=step["name"], name=name):
                        if job_name in DEPLOY_JOBS:
                            self.assertEqual(value, f"${{{{ secrets.{SHARED_SECRETS.get(name, name)} }}}}")
                        else:
                            self.assertRegex(value, r"^(''|placeholder|[a-z.-]*@([a-z-]+\.)*example\.com)$")

    def test_links_deploy_reads_the_dashboard_owner_without_a_csrf_secret(self):
        """The links app's owner addresses come from the dashboard's secrets (no LINKS_ACCESS_OWNER* secret exists); its
        owner values are read only where the secrets file is written; no CSRF secret is required."""
        self.assertLessEqual(set(SHARED_SECRETS), PERSONAL_INPUTS)
        self.assertLessEqual(set(SHARED_SECRETS.values()), PERSONAL_INPUTS)
        read = {}
        for step in steps(self.jobs["links-deploy"]):
            for name, value in step["env"].items():
                if match := re.fullmatch(r"\$\{\{ secrets\.([A-Z0-9_]+) \}\}", value):
                    read.setdefault(name, set()).add(match.group(1))
        self.assertEqual(read["LINKS_ACCESS_OWNER"], {"DASHBOARD_ACCESS_OWNER"})
        self.assertEqual(read["LINKS_ACCESS_OWNER_ALIASES"], {"DASHBOARD_ACCESS_OWNER_ALIASES"})
        self.assertNotIn("LINKS_CSRF_SIGNING_KEY", read)
        self.assertEqual(read["CLOUDFLARE_API_TOKEN"], {"CF_DEPLOY_TOKEN"})
        self.assertEqual(
            set(read), {*markers(WRAPPERS["links"][0])["secrets"], "LINKS_WORKER_SECRETS", "CLOUDFLARE_API_TOKEN"}
        )
        self.assertNotRegex(effective_ci(), r"secrets\.LINKS_ACCESS_OWNER")
        writers = [step["name"] for step in steps(self.jobs["links-deploy"]) if "LINKS_ACCESS_OWNER" in step["env"]]
        self.assertEqual(writers, ["Write the Worker secrets file"])

    def test_links_deploy_applies_migrations_before_the_worker_and_then_checks_production_and_the_host(self):
        """L2: after the hostname guard, `wrangler d1 migrations apply DB --remote` and then the real deploy through the
        wrapper in one step; then a check of the live version and the migrations through the API (reads only), the
        Access probe of the owner's half and the probe of the Worker's own anonymous answers."""
        links = steps(self.jobs["links-deploy"])
        names = [step["name"] for step in links]
        guard = names.index("Check the hostnames against production")
        [deploy] = [
            i for i, s in enumerate(links) if "deploy" in wrangler_commands(s["run"]) and "--dry-run" not in s["run"]
        ]
        self.assertLess(guard, deploy)
        script = links[deploy]["run"]
        self.assertLess(
            script.index("wrangler d1 migrations apply DB --remote --config ../wrangler.toml"),
            script.index("deploy-vars.mjs exec"),
        )
        check = links[deploy + 1]
        self.assertEqual(check["name"], "Check that production runs this commit")
        self.assertEqual(
            check["run"], 'bash "$GITHUB_WORKSPACE/tools/deploy-probes/production.sh" links ../wrangler.toml DB'
        )
        probe = (REPO / "tools/deploy-probes/production.sh").read_text()
        for command in ("deployments status", "versions view", 'd1 migrations list "$d1" --remote'):
            self.assertIn(f"wrangler {command}", probe)
        # Reads only: no deploy, upload, rollback, secret or SQL in the check.
        self.assertFalse(
            {"deploy", "versions upload", "versions deploy", "rollback", "secret"} & set(wrangler_commands(probe))
        )
        self.assertNotIn("execute", probe)
        self.assertEqual(
            names[deploy + 2 :],
            [
                "Check that Access answers unauthenticated requests",
                "Check that the Worker answers short links without Access",
                "Remove the secrets file",
                "Verify provider identities and record successful deployment",
                "Roll the deployed Workers back after a failed check",
            ],
        )
        # Only the last step, which runs when a step above failed, takes the Workers back (worker_rollback.py;
        # its condition is held by test_worker_release_workflow).
        for step in links[deploy + 1 : -1]:
            with self.subTest(step=step["name"]):
                self.assertFalse(
                    {"deploy", "versions upload", "versions deploy", "rollback", "secret"}
                    & set(wrangler_commands(step["run"]))
                )

    def test_links_holds_the_bundle_it_dry_runs_to_its_budget(self):
        """Links checks and Links deploy measure the dry run's bundle (deploy/bundle-size.mjs) in the step that writes
        it."""
        for job in ("links-deploy",):
            [dry] = [s for s in steps(self.jobs[job]) if "--dry-run" in s["run"] and "deploy-vars.mjs exec" in s["run"]]
            with self.subTest(job=job):
                self.assertIn('--outdir "$RUNNER_TEMP/links-bundle"', dry["run"])
                self.assertIn('node ../deploy/bundle-size.mjs "$RUNNER_TEMP/links-bundle"', dry["run"])
                self.assertLess(dry["run"].index("--outdir"), dry["run"].index("bundle-size.mjs"))

    def test_watch_deploy_reads_the_dashboard_owner_without_a_csrf_secret(self):
        """The watch app's owner addresses come from the dashboard's secrets (no WATCH_ACCESS_OWNER* secret exists); its
        owner values are read only where the secrets file is written; no CSRF secret is required."""
        read = {}
        for step in steps(self.jobs["watch-deploy"]):
            for name, value in step["env"].items():
                if match := re.fullmatch(r"\$\{\{ secrets\.([A-Z0-9_]+) \}\}", value):
                    read.setdefault(name, set()).add(match.group(1))
        self.assertEqual(read["WATCH_ACCESS_OWNER"], {"DASHBOARD_ACCESS_OWNER"})
        self.assertEqual(read["WATCH_ACCESS_OWNER_ALIASES"], {"DASHBOARD_ACCESS_OWNER_ALIASES"})
        self.assertNotIn("WATCH_CSRF_SIGNING_KEY", read)
        self.assertEqual(read["CLOUDFLARE_API_TOKEN"], {"CF_DEPLOY_TOKEN"})
        self.assertEqual(
            set(read), {*markers(WRAPPERS["watch"][0])["secrets"], "WATCH_WORKER_SECRETS", "CLOUDFLARE_API_TOKEN"}
        )
        self.assertNotRegex(effective_ci(), r"secrets\.WATCH_ACCESS_OWNER")
        writers = [step["name"] for step in steps(self.jobs["watch-deploy"]) if "WATCH_ACCESS_OWNER" in step["env"]]
        self.assertEqual(writers, ["Write the Worker secrets file"])

    def test_watch_deploy_guards_the_host_then_deploys_and_checks_production_and_access(self):
        """W2: after the dry run and the hostname guard, the real deploy through the wrapper (no D1); then the links
        app's check of the live version without its D1 part (reads only) and the Access probe of the whole host."""
        watch = steps(self.jobs["watch-deploy"])
        names = [step["name"] for step in watch]
        guard = names.index("Check the hostnames against production")
        [dry] = [i for i, s in enumerate(watch) if "--dry-run" in s["run"] and "deploy-vars.mjs exec" in s["run"]]
        [deploy] = [
            i for i, s in enumerate(watch) if "deploy" in wrangler_commands(s["run"]) and "--dry-run" not in s["run"]
        ]
        self.assertLess(dry, guard)
        self.assertLess(guard, deploy)
        self.assertNotIn("d1", watch[deploy]["run"])
        check = watch[deploy + 1]
        self.assertEqual(check["name"], "Check that production runs this commit")
        self.assertEqual(
            names[deploy + 2 :],
            [
                "Check that Access answers unauthenticated requests",
                "Remove the secrets file",
                "Verify provider identities and record successful deployment",
                "Roll the deployed Workers back after a failed check",
            ],
        )
        # Only the last step, which runs when a step above failed, takes the Workers back (worker_rollback.py;
        # its condition is held by test_worker_release_workflow).
        for step in watch[deploy + 1 : -1]:
            with self.subTest(step=step["name"]):
                self.assertFalse(
                    {"deploy", "versions upload", "versions deploy", "rollback", "secret"}
                    & set(wrangler_commands(step["run"]))
                )

    def test_watch_holds_the_bundle_it_dry_runs_to_its_budget(self):
        """Watch checks and Watch deploy measure the dry run's bundle (deploy/bundle-size.mjs) in the step that writes
        it."""
        for job in ("watch-deploy",):
            [dry] = [s for s in steps(self.jobs[job]) if "--dry-run" in s["run"] and "deploy-vars.mjs exec" in s["run"]]
            with self.subTest(job=job):
                self.assertIn('--outdir "$RUNNER_TEMP/watch-bundle"', dry["run"])
                self.assertIn('node ../deploy/bundle-size.mjs "$RUNNER_TEMP/watch-bundle"', dry["run"])
                self.assertLess(dry["run"].index("--outdir"), dry["run"].index("bundle-size.mjs"))

    def test_fleet_has_dedicated_secrets_readonly_probes_and_guarded_deploy(self):
        job = self.jobs["fleet-deploy"]
        deploy_steps = steps(job)
        [secret] = [step for step in deploy_steps if "deploy-vars.mjs secrets" in step["run"]]
        self.assertEqual(
            secret["env"],
            {
                "FLEET_ACCESS_OWNER": "${{ secrets.FLEET_ACCESS_OWNER }}",
                "FLEET_ACCESS_OWNER_ALIASES": "${{ secrets.FLEET_ACCESS_OWNER_ALIASES }}",
                "FLEET_REPORT_HMAC_KEY": "${{ secrets.FLEET_REPORT_HMAC_KEY }}",
                "FLEET_REPORT_HMAC_KEY_PREVIOUS": "${{ secrets.FLEET_REPORT_HMAC_KEY_PREVIOUS }}",
                "FLEET_WORKER_SECRETS": "${{ secrets.FLEET_WORKER_SECRETS }}",
            },
        )
        runs = "\n".join(step["run"] for step in deploy_steps)
        guard = runs.index("cf-guard.mjs --config fleet/wrangler.toml")
        deploy = runs.index('wrangler deploy "$PWD/../.compiled/worker/index.js" --no-bundle --config ../wrangler.toml')
        version = runs.index("production.sh")
        probe = runs.index("access.sh")
        self.assertLess(guard, deploy)
        self.assertLess(deploy, version)
        self.assertLess(version, probe)
        self.assertIn('access.sh" / /api/v1/fleetStatus', runs)
        self.assertNotIn("--remote", runs)
        self.assertNotIn("--var", runs)
        for name in ("fleet-deploy",):
            [dry] = [step for step in steps(self.jobs[name]) if "--dry-run" in step["run"]]
            self.assertIn('node ../deploy/bundle-size.mjs "$RUNNER_TEMP/fleet-bundle"', dry["run"])
        # Deploy releases Fleet and Home from green commits only; CI releases nothing.
        self.assertIn("fleet-deploy", source_jobs(DEPLOY_WORKFLOW.read_text()))
        self.assertIn("dashboard-deploy", source_jobs(DEPLOY_WORKFLOW.read_text()))
        self.assertNotIn("fleet-deploy", source_jobs(WORKFLOW.read_text()))

    def test_every_worker_deploy_other_than_ui_waits_for_the_ui_canary(self):
        """ui-deploy acts as the vanguard canary for every other Worker release (generated and HAND_KEPT alike):
        when ui-deploy runs in a release, every other Worker deploy waits for it to succeed first."""
        source = source_jobs(DEPLOY_WORKFLOW.read_text())
        self.assertNotIn("ui-deploy", needs(source["ui-deploy"]))
        for job_name in (*DEPLOY_JOBS, "website-deploy"):
            if job_name == "ui-deploy":
                continue
            block = source[job_name]
            with self.subTest(job=job_name):
                self.assertIn("ui-deploy", needs(block))
                self.assertIn(
                    "(needs.ui-deploy.result == 'success' || needs.record.outputs.ui_deploy != 'true')",
                    block,
                )

    def test_links_and_watch_accept_exactly_the_owner_values_the_dashboard_accepts(self):
        """The same secrets feed these wrappers: their owner and alias rules must be the same lines, or a valid
        dashboard value could stop Links deploy or Watch deploy, or the reverse. Here, in Changes, a change to any one
        wrapper runs this comparison, whichever app's checks it runs. A wrapper built on the shared core (WRAPPER_CORE)
        is held to the core's lines."""
        rules = r"^(?:const ACCESS_EMAIL|const MAX_ALIASES|const MAX_LIST_CHARS) = .+$"
        dashboard, links, watch, console = (
            re.findall(rules, wrapper_rules(WRAPPERS[app][0]), re.MULTILINE)
            for app in ("dashboard", "links", "watch", "newsletter-console")
        )
        self.assertEqual(len(dashboard), 3)
        self.assertEqual(links, dashboard)
        self.assertEqual(watch, dashboard)
        self.assertEqual(console, dashboard)

    def test_homes_deploy_waits_for_every_worker_it_binds(self):
        """Home's service bindings name other Workers' entrypoints (the apps' Ops, Fleet's projections, the relay's
        WebsiteSync), which must be live first: Dashboard deploy needs the deploy job of each bound Worker's release
        unit and goes on only after that job succeeded or did not run, so a release never binds a missing entrypoint."""
        units = {worker["script"]: worker["release"] for worker in load_catalog(REPO).workers}
        source = source_jobs(release_source())
        ci = source_jobs(WORKFLOW.read_text())
        deploys = {}
        for name in DEPLOY_JOBS:
            app = re.search(r"^      app: (\S+)$", source[name], re.MULTILINE)
            self.assertIsNotNone(app, name)
            deploys[app.group(1)] = name
        home = source["dashboard-deploy"]
        services = load(PRODUCTION["home"])["services"]
        self.assertGreaterEqual({service["service"] for service in services}, {"storage", "newsletter-console"})
        for service in services:
            with self.subTest(binding=service["binding"]):
                job = deploys[units[service["service"]]]
                if job in ci:
                    # Released by CI, whose run went green before Deploy releases Home from its commit.
                    self.assertNotIn(job, needs(home))
                    continue
                self.assertIn(job, needs(home))
                self.assertIn(f"needs.{job}.result == 'success'", home)

    def test_homes_github_actions_allowlist_names_workflows_that_run_on_main_by_themselves(self):
        """dashboard/worker/src/github-actions.ts reads the latest completed runs on main of ACTIONS_WORKFLOWS, one a
        tick: each must be a workflow of this repository that starts on main without a person (a push, a schedule or
        another workflow's run on main). A missing file would answer 404 every tick, and a dispatched-only one has no
        runs to read unless someone starts it."""
        source = (REPO / "dashboard" / "worker" / "src" / "github-actions.ts").read_text()
        table = source.split("export const ACTIONS_WORKFLOWS = [", 1)[1].split("] as const;", 1)[0]
        entries = re.findall(r"\{ file: '([a-z0-9-]+\.yml)', code: '(actions_[a-z0-9_]+_failed)' \}", table)
        self.assertEqual(len(entries), table.count("file:"))
        self.assertEqual(
            {file for file, _ in entries},
            {
                "ci.yml",
                "personal-cloud-reconcile.yml",
                "content-config.yml",
                "vps-drill.yml",
                "account-drill.yml",
                "code-backup.yml",
                "infra-auto-apply.yml",
                "deploy-state.yml",
                "secrets-sync.yml",
            },
        )
        self.assertEqual(len({code for _, code in entries}), len(entries))
        for file, _ in entries:
            with self.subTest(file=file):
                on = workflow_data(REPO / ".github" / "workflows" / file)["on"]
                push = on.get("push")
                pushed = isinstance(push, dict) and bool({"main", "**"} & set(push.get("branches", ["**"])))
                after = isinstance(on.get("workflow_run"), dict) and "main" in on["workflow_run"].get("branches", [])
                self.assertTrue(pushed or "schedule" in on or after, on)

    def test_homes_enabled_workflows_list_names_workflows_of_this_repository(self):
        """github-actions.ts reports a workflow of ACTIONS_ENABLED_WORKFLOWS that the states listing finds not active or
        does not list: each must be a workflow file here, or Home would report it every listing."""
        source = (REPO / "dashboard" / "worker" / "src" / "github-actions.ts").read_text()
        table = source.split("export const ACTIONS_ENABLED_WORKFLOWS = [", 1)[1].split("] as const;", 1)[0]
        files = re.findall(r"'([a-z0-9-]+\.yml)'", table)
        self.assertEqual(len(files), table.count("'") // 2)
        self.assertEqual(
            set(files),
            {
                "ci.yml",
                "personal-cloud-reconcile.yml",
                "private-deploy.yml",
                "private-ops.yml",
                "vps-drill.yml",
                "account-drill.yml",
                "content-config.yml",
                "code-backup.yml",
                "infra-auto-apply.yml",
                "deploy-state.yml",
                "secrets-sync.yml",
            },
        )
        for file in files:
            with self.subTest(file=file):
                self.assertTrue((REPO / ".github" / "workflows" / file).is_file())

    def test_the_newsletter_console_takes_only_homes_owner_identity_and_probes_both_hosts(self):
        """The console has no secret of its own: its deploy reads Home's identity secrets and Home's map (which the
        wrapper filters to the identity), never Home's analytics token; it guards the host, deploys, checks the version,
        then probes Access on the console's host and on Newsletter's read path; it ships after the VPS release, and
        Home's deploy, whose NEWSLETTER_CONSOLE binding names the console's Ops entrypoint, after it."""
        job = self.jobs["newsletter-console-deploy"]
        deploy_steps = steps(job)
        [secret] = [step for step in deploy_steps if "deploy-vars.mjs secrets" in step["run"]]
        self.assertEqual(
            secret["env"],
            {
                "NEWSLETTER_CONSOLE_ACCESS_OWNER": "${{ secrets.DASHBOARD_ACCESS_OWNER }}",
                "NEWSLETTER_CONSOLE_ACCESS_OWNER_ALIASES": "${{ secrets.DASHBOARD_ACCESS_OWNER_ALIASES }}",
                "DASHBOARD_WORKER_SECRETS": "${{ secrets.DASHBOARD_WORKER_SECRETS }}",
            },
        )
        self.assertNotIn("CF_ANALYTICS_TOKEN", job)
        self.assertNotIn("NEWSLETTER_CONSOLE_WORKER_SECRETS", effective_ci())
        runs = "\n".join(step["run"] for step in deploy_steps)
        guard = runs.index("cf-guard.mjs --config newsletter-console/wrangler.toml")
        deploy = runs.index('wrangler deploy "$PWD/../.compiled/worker/index.js" --no-bundle --config ../wrangler.toml')
        version = runs.index("production.sh")
        probe = runs.index('access.sh" / /api/v1/overview')
        self.assertLess(guard, deploy)
        self.assertLess(deploy, version)
        self.assertLess(version, probe)
        self.assertIn('PUBLIC_HOST="$NEWSLETTER_HOST" bash', runs)
        self.assertIn('access.sh" /api/newsletter/v1/overview', runs)
        self.assertNotIn("--remote", runs)
        # The console reads its engine: it waits for the VPS release (deploy.yml `platform-deploy`).
        self.assertIn("platform-deploy", needs(job))
        self.assertIn("newsletter-console-deploy", source_jobs(DEPLOY_WORKFLOW.read_text()))
        self.assertIn("dashboard-deploy", source_jobs(DEPLOY_WORKFLOW.read_text()))

    def test_deploy_jobs_pass_values_through_env_only(self):
        """No ${{ }} inside a deploy job's scripts (values reach them through env:), no account variable
        (account_id is committed), and only the environment's switches and secrets."""
        for job_name in DEPLOY_JOBS:
            job = self.jobs[job_name]
            self.assertNotIn("CLOUDFLARE_ACCOUNT_ID", job)
            self.assertIn("url: ${{ steps.config.outputs.url }}", job)
            for step in steps(job):
                with self.subTest(job=job_name, step=step["name"]):
                    self.assertNotIn("${{", step["run"])


if __name__ == "__main__":
    unittest.main()
