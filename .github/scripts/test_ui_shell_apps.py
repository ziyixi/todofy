"""The shared app switcher (packages/ui-shell/src/apps.ts) matches each app's own app.toml (name, icon, accent) and Worker routes."""

from pathlib import Path
import re
import tomllib
import unittest


ROOT = Path(__file__).absolute().parents[2]
APPS_TS = ROOT / "packages/ui-shell/src/apps.ts"
OWNER_ZONE = "ziyixi.science"
LINE = re.compile(
    r"\{ id: '(?P<id>[a-z0-9-]+)', name: '(?P<name>[^']+)', group: '(?P<group>[a-z]+)', "
    r"icon: '(?P<icon>[a-z0-9-]+)', hue: '(?P<hue>[a-z]+)', host: '(?P<host>[a-z0-9-]+)', path: '(?P<path>/[^']*)' \},"
)


def switcher_apps():
    return [match.groupdict() for match in LINE.finditer(APPS_TS.read_text())]


def entries():
    """Every app.toml entry by id, with the directory that declares it."""
    found = {}
    for path in sorted(ROOT.glob("*/app.toml")):
        for entry in tomllib.loads(path.read_text()).get("entries", []):
            found[entry["id"]] = (path.parent, entry)
    return found


def hosts(directory):
    """The Custom Domains of every Wrangler config in an app directory."""
    names = set()
    for path in directory.glob("**/wrangler.toml"):
        if "node_modules" in path.parts:
            continue
        for route in tomllib.loads(path.read_text()).get("routes", []):
            if isinstance(route, dict) and route.get("custom_domain"):
                names.add(route["pattern"])
    return names


class UiShellApps(unittest.TestCase):
    def test_the_file_keeps_one_parsable_line_per_app(self):
        text = APPS_TS.read_text()
        self.assertEqual(
            len(switcher_apps()), text.count("path: '"), "every app must be on one line in the checked shape"
        )
        self.assertGreater(len(switcher_apps()), 0)

    def test_each_app_has_its_entry_name_icon_hue_and_host(self):
        known = entries()
        for app in switcher_apps():
            with self.subTest(app=app["id"]):
                self.assertIn(app["id"], known, "no app.toml entry with this id")
                directory, entry = known[app["id"]]
                # One name per app: Home's tile, the switcher, the app's own bar and its tab title.
                self.assertEqual(app["name"], entry["name"])
                self.assertEqual(app["icon"], entry["icon"])
                self.assertEqual(app["hue"], entry["accent"])
                self.assertIn(f"{app['host']}.{OWNER_ZONE}", hosts(directory))

    def test_every_listed_owner_app_is_in_the_switcher(self):
        listed = {app["id"] for app in switcher_apps()}
        for entry_id, (_, entry) in entries().items():
            if entry.get("group") == "apps":
                with self.subTest(entry=entry_id):
                    self.assertIn(entry_id, listed, "a Home app tile without a switcher line")


if __name__ == "__main__":
    unittest.main()
