"""Which Worker configs may bind Home's ops entrypoints, its Durable Object and the apps' Ops entrypoints.

Home's OpsAgentApi takes its role, and OpsReportApi the reporting app's name, only from a binding's props; HomeState's
RPC takes the role and the clock as arguments from the Worker that calls it, and an app's Ops entrypoint runs a catalog
operation for whoever binds it. So who may bind them is the boundary (dashboard/docs/design.md section 16), and it holds
only as far as CI reads the configs: test_wrangler_configs.py checks the ones of this repository with these functions,
and private-check.yml runs this file over the pinned private checkout, where only an app's OpsReportApi binding is
allowed. That run prints no finding, only that one exists: the workflow's log is public.

    python3 .github/scripts/ops_bindings.py --private private

Standard library only (Python 3.11+, tomllib).
"""

import argparse
import sys
import tomllib
from pathlib import Path

HOME_WORKER = "home"
HOME_STATE = "HomeState"


def ops_entrypoint_findings(configs: dict[str, dict], personal_mcp: str) -> list[str]:
    """What breaks the rule of Home's ops entrypoints in `configs` (path -> parsed wrangler config): an OpsAgentApi
    binding outside Personal MCP's config, of another service, with props other than exactly `role` agent or owner, a
    role bound twice; any OpsReportApi binding."""
    findings = []
    roles = []
    for path, config in configs.items():
        for service in config.get("services", []):
            where = f"{path} {service['binding']}"
            entrypoint = service.get("entrypoint")
            if entrypoint == "OpsReportApi":
                findings.append(f"{where}: OpsReportApi is bound only privately")
            if entrypoint != "OpsAgentApi":
                continue
            if path != personal_mcp:
                findings.append(f"{where}: not Personal MCP")
            elif service.get("service") != HOME_WORKER:
                findings.append(f"{where}: not Home's")
            elif (
                not isinstance(service.get("props"), dict)
                or set(service["props"]) != {"role"}
                or service["props"]["role"] not in {"agent", "owner"}
            ):
                findings.append(f"{where}: props must be exactly role agent or owner")
            else:
                if service["props"]["role"] in roles:
                    findings.append(f"{path}: role {service['props']['role']} bound twice")
                roles.append(service["props"]["role"])
    return findings


def home_only_findings(configs: dict[str, dict], home: str | None) -> list[str]:
    """What only Home's own config (`home`; none for the private ones) may bind: a Durable Object of HomeState or of
    any class of Home's script (its RPC trusts the role and the clock it is given), and an app's `Ops` entrypoint (it
    runs a catalog operation for its caller: Home runs one only as its guardrails accept it)."""
    findings = []
    for path, config in configs.items():
        if path == home:
            continue
        for binding in config.get("durable_objects", {}).get("bindings", []):
            if binding.get("class_name") == HOME_STATE or binding.get("script_name") == HOME_WORKER:
                findings.append(f"{path} {binding.get('name')}: binds Home's Durable Object")
        for service in config.get("services", []):
            if service.get("entrypoint") == "Ops":
                findings.append(
                    f"{path} {service.get('binding')}: binds an app's Ops entrypoint, which only Home calls"
                )
    return findings


def private_findings(configs: dict[str, dict]) -> list[str]:
    """What breaks the rule in private Worker configs: any OpsAgentApi binding (Personal MCP's alone); an OpsReportApi
    binding that is not Home's, with props other than exactly `app` its own Worker's name, or a second one; and what
    only Home binds (home_only_findings)."""
    findings = home_only_findings(configs, None)
    for path, config in configs.items():
        reports = 0
        for service in config.get("services", []):
            where = f"{path} {service.get('binding')}"
            entrypoint = service.get("entrypoint")
            if entrypoint == "OpsAgentApi":
                findings.append(f"{where}: OpsAgentApi is Personal MCP's alone")
            if entrypoint != "OpsReportApi":
                continue
            reports += 1
            if service.get("service") != HOME_WORKER:
                findings.append(f"{where}: not Home's")
            elif service.get("props") != {"app": config.get("name")}:
                findings.append(f"{where}: props must be exactly app, its own Worker's name")
        if reports > 1:
            findings.append(f"{path}: OpsReportApi bound more than once")
    return findings


def private_configs(root: Path) -> dict[str, dict]:
    """Every wrangler config under `root` (but dependencies), by its path relative to it; one that does not parse is
    an empty config under a marked path, so that the caller refuses it."""
    configs = {}
    for path in sorted(root.rglob("wrangler*.toml")):
        relative = path.relative_to(root)
        if "node_modules" in relative.parts:
            continue
        try:
            configs[str(relative)] = tomllib.loads(path.read_text())
        except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError):
            configs[f"{relative} (unreadable)"] = {"services": [{"binding": "?", "entrypoint": "OpsAgentApi"}]}
    return configs


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--private", required=True, type=Path, help="the pinned private checkout")
    root = parser.parse_args(argv).private
    if not root.is_dir():
        print("::error::PRIVATE_OPS_BINDINGS_UNREADABLE")
        return 1
    if private_findings(private_configs(root)):
        print("::error::PRIVATE_OPS_BINDINGS_INVALID")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
