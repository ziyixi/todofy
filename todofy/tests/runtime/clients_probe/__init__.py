"""Stage and start the client probe Worker (see entry.ts) under real workerd."""

import uuid
from collections.abc import Iterator
from pathlib import Path

from tests.runtime.harness import ROOT, Worker, start_worker

# Same runtime as the shipped Worker (compatibility date; D1 so the shared harness can apply
# the migrations); no assets, DO or cron.
CONFIG = """\
name = "todofy-clients-probe"
main = "test/clients-probe.ts"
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
    config = ROOT / "worker" / f"wrangler.clients-probe-{uuid.uuid4().hex}.toml"
    config.write_text(CONFIG)
    try:
        yield from start_worker(str(config), state, variables)
    finally:
        config.unlink(missing_ok=True)
        config.with_suffix(".model-test.json").unlink(missing_ok=True)
