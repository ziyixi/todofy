"""The private apps' scheduled jobs, for Home's private catalogue.

A public app's `[[jobs]]` stand in Home's source (catalog.py `declared_jobs_region`). A private app's would publish what
it runs, so the parent's .github/scripts/private_catalog.py adds them to the catalogue instead (`jobs`), Home checks
them against its entries (dashboard/worker/src/private-jobs.ts) and shows them on the same page.
"""

from __future__ import annotations

from pathlib import Path

from catalog import private_switcher_places, read_toml
from completeness import platform_block, private_files
from scheduled_jobs import declared, job_row


def private_jobs(root: Path, entries: list[dict]) -> list[dict]:
    """Every job that an app of the private checkout `root` declares, by app: under the app's page entry, as its place
    in the switcher names it, or its first one. An app without an entry shows nowhere on Home, so its jobs have no
    row."""
    rows = []
    for path in private_files(root, "app.toml"):
        app, manifest = path.parent.name, read_toml(path)
        own = [entry for entry in entries if entry["id"] == app or entry["id"].startswith(f"{app}-")]
        if own:
            places = private_switcher_places(platform_block(manifest, app), own)
            entry = places[0]["entry"] if places else own[0]["id"]
            rows += [job_row(job, entry) for job in declared(manifest, app)]
    return rows
