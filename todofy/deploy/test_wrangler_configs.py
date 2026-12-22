"""The committed production configs, wrangler.toml (todofy-core) and gateway/wrangler.toml (todofy).

These are the static checks the retired CI config generator made on GitHub variables.
"""

import re
import tomllib
from datetime import datetime, time, timedelta, timezone
from typing import Any

import pytest
from ziyixi_proto.todofy.report.v1 import report_pb
from ziyixi_proto.wire_json import field_rules

from deploy.deploy_vars import CONFIGS, INJECTED, ROOT, SECRETS

MAX_TOP_N = int(field_rules(report_pb.RecommendationReport, "top_n").maximum or 0)


def _load(worker: str) -> dict[str, Any]:
    return tomllib.loads(CONFIGS[worker].read_text())


CORE = _load("core")
GATEWAY = _load("gateway")
DOMAIN = re.compile(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
# The vars each Worker has in production: committed ones plus the deploy's --var.
CORE_VARS = {
    "TODOFY_PUBLIC_HOST",
    "MAIL_SOURCE_ID",
    "GEMINI_DAILY_TOKEN_BUDGET",
    "REPORT_DEFAULT_TOP",
    "REPORT_PRECOMPUTE_UTC",
    "LEGACY_TEXT_RETENTION_DAYS",
    "REPORT_CARRYOVER_DAYS",
}
GATEWAY_VARS = {
    "TODOFY_PUBLIC_HOST",
    "TODOFY_HOOKS_HOSTS",
    "ACCESS_ISSUER",
    "ACCESS_AUDIENCE",
    "TASKS_PUBLIC_URL",
}


def _integer(value: str, minimum: int, maximum: int) -> bool:
    return re.fullmatch(r"0|[1-9][0-9]{0,11}", value) is not None and minimum <= int(value) <= maximum


@pytest.mark.parametrize("worker", ["core", "gateway"])
def test_the_top_level_is_production(worker: str) -> None:
    config = _load(worker)
    assert config["name"] == {"core": "todofy-core", "gateway": "todofy"}[worker]
    assert "env" not in config and "keep_vars" not in config
    assert config["workers_dev"] is False and config["preview_urls"] is False
    # Its spans go to our own trace store and nowhere else; the core's half is the service check's to require.
    traces = {"enabled": True, "destinations": ["traces"], "persist": False}
    assert config["observability"] == {"enabled": True, "traces": traces}
    assert not [name for name in config["vars"] if name.startswith("DEV_")]
    assert all(isinstance(value, str) for value in config["vars"].values())
    assert re.fullmatch(r"[a-f0-9]{32}", config["account_id"])
    # Owner emails are Worker secrets (--secrets-file), never vars; no address in a public file.
    assert "@" not in "".join(line for line in CONFIGS[worker].read_text().splitlines() if not line.startswith("#"))


def test_the_committed_vars_are_exactly_the_static_ones() -> None:
    assert set(CORE["vars"]) == CORE_VARS
    assert set(GATEWAY["vars"]) == GATEWAY_VARS
    for worker, config in (("core", CORE), ("gateway", GATEWAY)):
        assert not set(config["vars"]) & {item.name for item in (*INJECTED[worker], *SECRETS[worker])}, worker
    # Test-only timing knobs keep their code defaults; the build is the deploy's commit.
    never = ("GEMINI_TIMEOUT_MS", "BUILD_SHA", "ACCESS_OWNER", "ACCESS_OWNER_ALIASES")
    for name in never:
        assert name not in CORE["vars"] and name not in GATEWAY["vars"], name


def test_both_workers_share_account_date_and_public_host() -> None:
    assert CORE["account_id"] == GATEWAY["account_id"]
    assert CORE["compatibility_date"] == GATEWAY["compatibility_date"]
    assert CORE["vars"]["TODOFY_PUBLIC_HOST"] == GATEWAY["vars"]["TODOFY_PUBLIC_HOST"]


def test_core_shape() -> None:
    assert (ROOT / CORE["main"]).is_file()
    # No public entry and nothing that would give it one.
    for key in ("routes", "assets", "triggers", "durable_objects"):
        assert key not in CORE, key
    [database] = CORE["d1_databases"]
    assert list((ROOT / database["migrations_dir"]).glob("*.sql"))
    assert re.fullmatch(r"[a-zA-Z0-9_-]{1,63}", database["database_name"])
    assert UUID.fullmatch(database["database_id"])
    assert CORE["r2_buckets"] == [{"binding": "BACKUPS", "bucket_name": "todofy-backups"}]


def test_core_vars() -> None:
    variables = CORE["vars"]
    assert DOMAIN.fullmatch(variables["TODOFY_PUBLIC_HOST"])
    assert re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", variables["MAIL_SOURCE_ID"])
    assert _integer(variables["GEMINI_DAILY_TOKEN_BUDGET"], 1, 1_000_000_000)
    assert _integer(variables["REPORT_DEFAULT_TOP"], 1, MAX_TOP_N)
    assert re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", variables["REPORT_PRECOMPUTE_UTC"])
    assert _integer(variables["LEGACY_TEXT_RETENTION_DAYS"], 0, 36_500)
    # The brief carries up to 14 days of mail still awaiting a decision (core/carryover.ts).
    assert _integer(variables["REPORT_CARRYOVER_DAYS"], 0, 14)


def test_report_is_stored_before_the_morning_newsletter_run_all_year() -> None:
    """The Newsletter reads it at the end of its 06:00 Pacific run; retries come ten minutes apart."""
    stored = datetime.strptime(CORE["vars"]["REPORT_PRECOMPUTE_UTC"] + "+0000", "%H:%M%z")
    for pacific in (-8, -7):
        local = stored.astimezone(timezone(timedelta(hours=pacific)))
        assert time(4) <= local.time() <= time(5, 45)


def test_gateway_has_no_store_of_its_own() -> None:
    assert (CONFIGS["gateway"].parent / GATEWAY["main"]).is_file()
    assert "d1_databases" not in GATEWAY and "r2_buckets" not in GATEWAY


def test_gateway_routes_are_the_public_host_then_every_hooks_host() -> None:
    variables = GATEWAY["vars"]
    public_host = variables["TODOFY_PUBLIC_HOST"]
    hooks_hosts = variables["TODOFY_HOOKS_HOSTS"].split(",")
    assert DOMAIN.fullmatch(public_host)
    assert 1 <= len(hooks_hosts) <= 4 and len(set(hooks_hosts)) == len(hooks_hosts)
    assert all(DOMAIN.fullmatch(host) for host in hooks_hosts)
    assert len(",".join(hooks_hosts)) <= 2048
    # The gateway matches the public host first, so a shared name would make the hooks unreachable.
    assert public_host not in hooks_hosts
    assert GATEWAY["routes"] == [{"pattern": host, "custom_domain": True} for host in (public_host, *hooks_hosts)]
    assert re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com", variables["ACCESS_ISSUER"])
    assert re.fullmatch(r"[a-f0-9]{64}", variables["ACCESS_AUDIENCE"])


CORE_TEST_CONFIG = ROOT / "wrangler.test.toml"
GATEWAY_TEST_CONFIGS = ("gateway/wrangler.test.toml", "gateway/wrangler.test-auth.toml")
# What a test config repeats: a change of one copy alone (a binding's props, a migration tag, the cron) fails below, and
# the runtime tests run the other.
CORE_SHAPE = (
    "main",
    "compatibility_date",
    "migrations",
    "analytics_engine_datasets",
    "services",
)
GATEWAY_SHAPE = (
    "main",
    "compatibility_date",
    "assets",
    "durable_objects",
    "migrations",
    "triggers",
    "analytics_engine_datasets",
)


def test_core_test_config_matches_the_shipped_core() -> None:
    config = tomllib.loads(CORE_TEST_CONFIG.read_text())
    assert config["name"] == CORE["name"] == "todofy-core"
    for key in CORE_SHAPE:
        assert config[key] == CORE[key], key
    # The shipped config names the production database; the test one a placeholder id.
    [database] = config["d1_databases"]
    [shipped] = CORE["d1_databases"]
    for key in ("binding", "migrations_dir"):
        assert database[key] == shipped[key], key
    assert config["vars"]["TODOFY_PUBLIC_HOST"].endswith(".localhost")


@pytest.mark.parametrize("name", GATEWAY_TEST_CONFIGS)
def test_gateway_test_configs_match_the_shipped_gateway(name: str) -> None:
    config = tomllib.loads((ROOT / name).read_text())
    for key in GATEWAY_SHAPE:
        assert config[key] == GATEWAY[key], key
    assert config["vars"]["TODOFY_PUBLIC_HOST"].endswith(".localhost")
