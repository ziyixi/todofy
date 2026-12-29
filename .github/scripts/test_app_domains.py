"""The five domains depend on one another only as docs/service-catalog.md "Domains" allows:
python3 -m unittest discover -s .github/scripts

This is the domain part of rule ISOLATION of tools/rules/rules.toml. tools/service-catalog/domains.py reads every app's
bindings, resources, volume claims, in-cluster addresses, declared HTTP calls and imported contracts; this test runs it
on the whole repository, because only the audits stage every app's sources, and checks that each interface it names is a
service of proto/. Its rules on synthetic apps: tools/service-catalog/tests/test_domains.py.
"""

import re
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
import catalog  # noqa: E402 - found through the path above
import domains  # noqa: E402 - as above


def proto_services() -> set[str]:
    """Every service of the public IDL, by its full name."""
    services = set()
    for path in sorted((REPO / "proto").rglob("*.proto")):
        text = path.read_text(encoding="utf-8")
        package = re.search(r"(?m)^package\s+([\w.]+);", text)
        if package is not None:
            services |= {f"{package.group(1)}.{name}" for name in re.findall(r"(?m)^service\s+(\w+)", text)}
    return services


class AppDomains(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.catalog = catalog.load_catalog(REPO)
        cls.found = domains.check(cls.catalog)
        cls.baseline = domains.read_baseline(REPO)

    def test_no_dependency_between_domains_breaks_the_rules(self):
        new = [finding.render() for finding in self.found if finding.key not in self.baseline]
        self.assertEqual(new, [], f"rule ISOLATION (docs/service-catalog.md#domains), not in {domains.BASELINE}")

    def test_every_named_interface_is_a_proto_service(self):
        self.assertEqual(sorted(set(domains.INTERFACES.values()) - proto_services()), [])

    def test_the_front_doors_are_platform_apps(self):
        for app in domains.FRONT_DOORS:
            self.assertEqual(self.catalog.apps[app]["domain"], domains.PLATFORM)

    def test_the_check_reads_what_it_judges(self):
        """The scan finds the calls it must know of: with none of a kind, a changed file layout would pass silently."""
        apps = domains.public_apps(self.catalog)
        kinds = {edge.kind for edge in domains.edges_of(apps, domains.k3s_objects(REPO))}
        self.assertLessEqual({"binding", "proto"}, kinds)
        self.assertLess(10, len(domains.interfaces_of(apps)))

    def test_every_declared_http_call_is_judged(self):
        edges = domains.edges_of(domains.public_apps(self.catalog), domains.k3s_objects(REPO))
        declared = {
            (app, call["app"], call.get("service"))
            for app, manifest in self.catalog.apps.items()
            for call in manifest.get("dependencies", [])
            if call["via"] == "http" and call["app"] not in {"external", app}
        }
        self.assertIn(("newsletter", "todofy", None), declared)
        self.assertLessEqual(declared, {(edge.caller, edge.callee, edge.contract) for edge in edges})


if __name__ == "__main__":
    unittest.main()
