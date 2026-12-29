"""The shared app switcher (packages/ui-shell/src/apps.ts) matches each app's own app.toml (name, icon, accent) and
Worker routes, and every app lists the same apps: each owner page gets the private apps' rows from Home's ShellApps
(its Worker binds it and writes them into the page), and Home only makes rows a switcher can draw. The owner's public
site is a row too, but has no switcher of its own."""

import re
import sys
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(ROOT / "tools/service-catalog"))

from catalog import DOMAINS  # noqa: E402 - found through the path above

APPS_TS = ROOT / "packages/ui-shell/src/apps.ts"
ICONS_TS = ROOT / "packages/ui-shell/src/icon-paths.ts"
INJECT_TS = ROOT / "packages/ui-shell/src/inject.ts"
ROWS_TS = ROOT / "packages/ui-shell/src/rows.ts"
TOKENS_TS = ROOT / "packages/ui-tokens/src/index.ts"
HOME_ROWS_TS = ROOT / "dashboard/worker/src/shell-rows.ts"
HOME_SHELL_TS = ROOT / "dashboard/worker/src/shell-apps.ts"
REGISTRY_PROTO = ROOT / "proto/dashboard/ui/v1/registry.proto"
OWNER_ZONE = "ziyixi.science"
HOME_WORKER = "home"
SHELL_BINDING = {"binding": "SHELL", "service": HOME_WORKER, "entrypoint": "ShellApps"}
# How a Worker puts Home's rows into its page: an assets response, its front door's assets, or its own markup.
WRITES_ROWS = re.compile(r"\b(?:withShellApps|shellAssets|privateShellApps)\(")
LINE = re.compile(
    r"\{ id: '(?P<id>[a-z0-9-]+)', name: '(?P<name>[^']+)', group: '(?P<group>[a-z]+)', "
    r"icon: '(?P<icon>[a-z0-9-]+)', hue: '(?P<hue>[a-z]+)', host: '(?P<host>[a-z0-9-]+)', path: '(?P<path>/[^']*)', "
    r"order: (?P<order>\d+)(?P<more>, more: true)?(?P<site>, site: true)? \},"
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


def configs(directory):
    """Every Wrangler config in an app directory (not a test's), by path."""
    return {
        path: tomllib.loads(path.read_text())
        for path in sorted(directory.glob("**/wrangler.toml"))
        if not {"node_modules", "test"} & set(path.relative_to(directory).parts)
    }


def custom_domains(config):
    return {
        route["pattern"] for route in config.get("routes", []) if isinstance(route, dict) and route.get("custom_domain")
    }


def hosts(directory):
    """The Custom Domains of every Wrangler config in an app directory."""
    return set().union(*(custom_domains(config) for config in configs(directory).values()))


def serving_config(app):
    """The config of the Worker that serves an app's page, with its path."""
    directory, _ = entries()[app["id"]]
    host = f"{app['host']}.{OWNER_ZONE}"
    [found] = [(path, config) for path, config in configs(directory).items() if host in custom_domains(config)]
    return found


def worker_sources(path, config):
    """The TypeScript sources of a Worker: the directory of its `main` module, without tests."""
    source = (path.parent / config["main"]).resolve().parent
    return [file for file in sorted(source.glob("**/*.ts")) if "test" not in file.relative_to(source).parts]


def proto_allowed(field):
    """A registry field's allowed values (registry.proto)."""
    match = re.search(rf"string {field} = \d+ \[.*?allowed: \[(.*?)\]", REGISTRY_PROTO.read_text(), re.DOTALL)
    assert match, field
    return re.findall(r'"([a-z0-9-]+)"', match.group(1))


def number(path, name):
    match = re.search(rf"export const {name} = (\d+);", path.read_text())
    assert match, (path, name)
    return int(match.group(1))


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
            if entry.get("group") in {"apps", "sites"}:
                with self.subTest(entry=entry_id):
                    self.assertIn(entry_id, listed, "a Home app tile without a switcher line")

    def test_only_a_public_site_opens_apart_from_the_owner_apps(self):
        known = entries()
        for app in switcher_apps():
            with self.subTest(app=app["id"]):
                _, entry = known[app["id"]]
                self.assertEqual(app["site"] is not None, entry["group"] == "sites")
                self.assertEqual(app["site"] is not None, entry["access"] is False)

    def test_every_page_gets_the_private_rows_from_home(self):
        """The private apps are never in apps.ts, so a page lists them only when its Worker asks Home's ShellApps and
        writes the answer into the page: every switcher app's Worker binds it (Home serves its own) and calls one of
        @ziyixi/ui-shell/inject's writers. The public site draws no switcher, and must not learn of them."""
        for app in switcher_apps():
            with self.subTest(app=app["id"]):
                if app["site"] is not None:
                    _, config = serving_config(app)
                    self.assertNotIn("SHELL", {service["binding"] for service in config.get("services", [])})
                    continue
                path, config = serving_config(app)
                if config["name"] == HOME_WORKER:
                    self.assertIn("class ShellApps extends WorkerEntrypoint", HOME_SHELL_TS.read_text())
                else:
                    shell = [service for service in config.get("services", []) if service["binding"] == "SHELL"]
                    self.assertEqual(shell, [SHELL_BINDING], f"{path.relative_to(ROOT)} must bind Home's ShellApps")
                writers = [file for file in worker_sources(path, config) if WRITES_ROWS.search(file.read_text())]
                self.assertTrue(writers, f"{config['name']} never writes Home's rows into its page")

    def test_home_makes_only_rows_a_switcher_draws(self):
        """Home builds the private rows from its registry (icon, accent, domain) and the catalogue's places (order);
        the page drops a list with any row its switcher cannot draw, so the sets and bounds must agree."""
        icons = set(re.findall(r"^  '?([a-z0-9-]+)'?:", ICONS_TS.read_text(), re.MULTILINE))
        self.assertLessEqual(set(proto_allowed("icon")), icons, "an icon Home allows that the switcher cannot draw")
        hues = set(re.findall(r"^  ([a-z]+): \[", TOKENS_TS.read_text(), re.MULTILINE))
        self.assertLessEqual(set(proto_allowed("accent")), hues, "an accent Home allows without a switcher hue")
        groups = re.findall(r"\{ id: '([a-z]+)', name: '[^']+' \}", APPS_TS.read_text())
        self.assertEqual(groups, list(DOMAINS))
        # A row's group is its entry's domain, one Home's IDL allows and its registry check knows.
        self.assertEqual(proto_allowed("domain"), list(DOMAINS))
        self.assertEqual(number(HOME_ROWS_TS, "SHELL_ROWS_MAX"), number(INJECT_TS, "SHELL_ROWS_MAX"))
        self.assertEqual(number(HOME_ROWS_TS, "SHELL_ORDER_MAX"), number(ROWS_TS, "SHELL_ORDER_MAX"))


if __name__ == "__main__":
    unittest.main()
