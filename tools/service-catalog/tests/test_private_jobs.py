"""The private apps' jobs in Home's private catalogue (private_jobs.py), on synthetic applications."""

import tempfile
import unittest
from pathlib import Path

import private_jobs

PLATFORM = 'target = "cloudflare"\n[platform]\nprofile = "owner-app"\nstate = "stateless"\n'
PLACE = '[platform.switcher]\ngroup = "research"\norder = 1\n'
JOB = """
[[jobs]]
id = "{}"
title = "示例任务"
schedule = "40 1,13 * * *"
time_zone = "Etc/UTC"
catch_up = "latest"
timeout_minutes = 60
give_up_hours = {}
"""
ENTRIES = [
    {"id": "alpha-ops", "group": "services"},
    {"id": "alpha", "group": "apps", "url": "https://alpha.example/"},
    {"id": "beta-ops", "group": "services"},
]


class PrivateJobs(unittest.TestCase):
    def test_each_declared_job_stands_under_its_app_s_page(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def write(name: str, text: str) -> None:
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text)

            write("alpha/app.toml", PLATFORM + PLACE + JOB.format("alpha-read", 6))
            # Without a page of its own: its first entry. Without an entry, or without a job: nothing.
            write("beta/app.toml", PLATFORM + JOB.format("beta-copy", 20))
            write("gamma/app.toml", PLATFORM + JOB.format("gamma-copy", 20))
            rows = private_jobs.private_jobs(root, ENTRIES)
            self.assertEqual(
                [(row["id"], row["entry"]) for row in rows], [("alpha-read", "alpha"), ("beta-copy", "beta-ops")]
            )
            self.assertEqual(
                rows[0],
                {
                    "id": "alpha-read",
                    "entry": "alpha",
                    "title": "示例任务",
                    "schedule": "40 1,13 * * *",
                    "time_zone": "Etc/UTC",
                    "timeout_minutes": 60,
                    "give_up_hours": 6,
                },
            )
            write("alpha/app.toml", PLATFORM + PLACE + JOB.format("alpha-read", 0))
            with self.assertRaises(ValueError):
                private_jobs.private_jobs(root, ENTRIES)


if __name__ == "__main__":
    unittest.main()
