"""The `[[jobs]]` declarations: what is refused, and that the real ones hold."""

import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import catalog
import scheduled_jobs as jobs

GOOD = {
    "id": "demo-backup",
    "title": "示例备份",
    "schedule": "35 11 * * *",
    "time_zone": "Etc/UTC",
    "catch_up": "latest",
    "timeout_minutes": 30,
    "give_up_hours": 12,
}


class JobsTests(unittest.TestCase):
    def refused(self, field: str, **changes: object) -> None:
        with self.subTest(changes), self.assertRaisesRegex(ValueError, field):
            jobs.check({**GOOD, **changes})

    def test_a_declaration_is_kept_as_written(self):
        self.assertEqual(jobs.declared({"jobs": [GOOD]}, "demo"), [GOOD])
        self.assertEqual(jobs.declared({}, "demo"), [])
        for schedule in ("*/30 * * * *", "17 * * * *", "0 6-20/2 * * 1,3", "4 4 1 1-12 *"):
            jobs.check({**GOOD, "schedule": schedule})

    def test_wrong_fields_are_refused_by_name(self):
        self.refused("fields", retry=3)
        self.refused("id", id="Demo")
        self.refused("exclusive", exclusive="../lock")
        self.refused("title", title="")
        self.refused("catch_up", catch_up="all")
        self.refused("timeout_minutes", timeout_minutes=0)
        self.refused("timeout_minutes", timeout_minutes=13 * 60)
        self.refused("give_up_hours", give_up_hours=True)
        self.refused("time_zone", time_zone="Mars/Olympus")
        for schedule in ("@daily", "35 11 * *", "60 11 * * *", "5-1 * * * *", "0 6 * * MON", "*/0 * * * *", 35):
            self.refused("schedule", schedule=schedule)
        with self.assertRaisesRegex(ValueError, "demo.job ids"):
            jobs.declared({"jobs": [GOOD, GOOD]}, "demo")

    def test_a_local_time_that_a_clock_change_skips_is_refused(self):
        self.refused("clock change", schedule="40 2 * * *", time_zone="America/Los_Angeles")
        jobs.check({**GOOD, "schedule": "40 2 * * *"})
        jobs.check({**GOOD, "schedule": "0 6 * * *", "time_zone": "America/Los_Angeles"})
        jobs.check({**GOOD, "schedule": "17 * * * *", "time_zone": "America/Los_Angeles"})

    def test_a_cronjob_looks_every_hour_and_leaves_a_run_its_time(self):
        look = {"schedule": "35 * * * *", "deadline": 1890}
        self.assertIsNone(jobs.look_problem(GOOD, look))
        self.assertIn("没有 CronJob demo-backup", jobs.look_problem(GOOD, None) or "")
        self.assertIn("'35 * * * *'", jobs.look_problem(GOOD, {**look, "schedule": "35 11 * * *"}) or "")
        self.assertIn("activeDeadlineSeconds", jobs.look_problem(GOOD, {**look, "deadline": 1889}) or "")

    def test_an_hourly_job_is_looked_at_twice_an_hour(self):
        self.assertEqual(jobs.looks({**GOOD, "schedule": "47 * * * *"}), "17,47 * * * *")
        self.assertEqual(jobs.looks({**GOOD, "schedule": "5,35 * * * *"}), "5,35 * * * *")
        self.assertEqual(jobs.looks({**GOOD, "schedule": "40 5,17 * * *"}), "40 * * * *")

    def test_the_work_of_a_day_is_looked_at_only_on_that_day(self):
        mail = {**GOOD, "schedule": "0 6 * * *", "time_zone": "America/Los_Angeles", "once_per": "day"}
        self.assertEqual(jobs.looks({**mail, "give_up_hours": 15}), "0 6-20 * * *")
        self.assertEqual((jobs.look_zone(mail), jobs.look_zone(GOOD)), ("America/Los_Angeles", "Etc/UTC"))
        self.refused("once_per", once_per="week")
        self.refused("once_per", once_per="day", give_up_hours=14)
        self.refused("once_per", once_per="day", schedule="0 6,7 * * *")
        with self.assertRaisesRegex(ValueError, "once_per"):
            jobs.go_source([mail], "demo", "jobs")

    def test_the_go_package_asks_for_a_method_for_every_job(self):
        source = jobs.go_source([{**GOOD, "exclusive": "copies"}, {**GOOD, "id": "demo-2-day"}], "demo", "jobs")
        self.assertIn('{ID: "demo-backup", Schedule: "35 11 * * *", TimeZone: "Etc/UTC", CatchUp: "latest"', source)
        self.assertIn('Exclusive: "copies"}', source)
        for line in ("\tDemoBackup(run *durable.Run) (map[string]any, error)\n", '"demo-2-day": handlers.Demo2Day,'):
            self.assertIn(line, source)
        with self.assertRaisesRegex(ValueError, "demo.job ids"):
            jobs.go_source([{**GOOD, "id": "a-1b"}, {**GOOD, "id": "a1b"}], "demo", "jobs")

    def test_a_worker_s_jobs_are_written_into_its_source(self):
        app = catalog.load_catalog().apps["links"]
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "links/worker/src/jobs.ts"
            source.parent.mkdir(parents=True)
            begin, end = (f"  // {word} service-catalog jobs\n" for word in ("BEGIN", "END"))
            source.write_text(f"export const JOBS = {{\n{begin}{end}}};\n")
            demo = SimpleNamespace(root=Path(directory), apps={"links": {**app, "jobs": [GOOD]}})
            written = catalog.job_files(demo)["links/worker/src/jobs.ts"]
            row = "{ id: 'demo-backup', schedule: '35 11 * * *', timeZone: 'Etc/UTC', catchUp: 'latest', "
            self.assertIn(f"{begin}  'demo-backup': {row}timeoutMinutes: 30, giveUpHours: 12 }},\n{end}", written)
            source.write_text("export const JOBS = {};\n")
            with self.assertRaisesRegex(catalog.CatalogError, "links.jobs"):
                catalog.job_files(demo)

    def test_the_catalog_reads_every_app_s_jobs_and_no_two_share_an_id(self):
        loaded = catalog.load_catalog()
        found = [job["id"] for app, data in loaded.apps.items() for job in jobs.declared(data, app)]
        self.assertIn("platform-backup", found)
        self.assertEqual(len(found), len(set(found)))

    def test_home_lists_every_job_under_its_app_s_entry(self):
        links = {**catalog.load_catalog().apps["links"], "jobs": [GOOD]}
        rows = catalog.declared_jobs_region(SimpleNamespace(apps={"links": links}))
        self.assertIn("id: 'demo-backup', entry: 'links', title: '示例备份', schedule: '35 11 * * *'", rows)
        with self.assertRaisesRegex(catalog.CatalogError, "unique among all apps"):
            catalog.declared_jobs_region(SimpleNamespace(apps={"links": links, "tasks": links}))


if __name__ == "__main__":
    unittest.main()
