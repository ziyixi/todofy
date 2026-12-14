"""Stage and start the reports probe Worker (see entry.ts) under real workerd."""

import uuid
from collections.abc import Iterator
from pathlib import Path

from tests.runtime.harness import ROOT, Worker, start_worker

# Same runtime as the shipped core; D1 with the real migrations. No assets, cron or Durable Object: the probe
# passes its own budget to the modules as the coordinator.
CONFIG = """\
name = "todofy-reports-probe"
main = "test/reports-probe.ts"
compatibility_date = "2026-09-08"
workers_dev = false
preview_urls = false

[[d1_databases]]
binding = "DB"
database_name = "todofy"
database_id = "00000000-0000-4000-8000-000000000000"
migrations_dir = "../migrations"
"""


def start_probe(state: Path, variables: dict[str, str]) -> Iterator[Worker]:
    # Placed inside todofy/worker/ so Wrangler resolves @ziyixi/* from todofy/worker/node_modules.
    config = ROOT / "worker" / f"wrangler.reports-probe-{uuid.uuid4().hex}.toml"
    config.write_text(CONFIG)
    try:
        yield from start_worker(str(config), state, variables)
    finally:
        config.unlink(missing_ok=True)
        config.with_suffix(".model-test.json").unlink(missing_ok=True)
