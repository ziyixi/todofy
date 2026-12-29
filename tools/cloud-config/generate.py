#!/usr/bin/env python3
"""Materialize public identities into the existing sole production configs."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
from pathlib import Path, PurePosixPath

from cloud_profile import (
    ProfileError,
    connection_vars,
    fail,
    image_package,
    image_repository,
    load_profile,
    load_resources,
    owner_machine_secrets,
    read_public,
    require,
    vps_services,
    worker_secret_specs,
)

REPO = (
    Path(os.environ["BUILD_WORKSPACE_DIRECTORY"])
    if "BUILD_WORKSPACE_DIRECTORY" in os.environ
    else Path(__file__).resolve().parents[2]
)
IDENTITY_MODULE = "dashboard/worker/src/resource-identities.ts"
PLATFORM_IDENTITY = "infra/platform-identity.tf"
# One public secret manifest per Worker that runs a script (worker_secret_manifests); generation owns every *.json here,
# so a manifest whose Worker is gone is stale too.
SECRET_MANIFESTS = "tools/cloud-config/secrets"


def literal_field(text: str, name: str, value: str, section: str | None = None) -> str:
    """Replace one quoted field only; preserve comments and all unrelated bytes."""
    start, end = 0, len(text)
    if section is not None:
        blocks = list(re.finditer(r"(?m)^\[\[?([^\]\n]+)\]\]?[ \t]*(?:#.*)?$", text))
        found = [
            (index, match)
            for index, match in enumerate(blocks)
            if match.group(1) == section and not match.group(0).startswith("[[")
        ]
        require(len(found) == 1, "config section " + section)
        index, match = found[0]
        start = match.end()
        end = blocks[index + 1].start() if index + 1 < len(blocks) else len(text)
    else:
        first = re.search(r"(?m)^\[", text)
        end = first.start() if first else len(text)
    body = text[start:end]
    pattern = re.compile(r"(?m)^(" + re.escape(name) + r'\s*=\s*)"[^"\n]*"(?=\s*(?:#.*)?$)')
    require(len(pattern.findall(body)) == 1, "config field " + name)
    body = pattern.sub(lambda match: match.group(1) + json.dumps(value), body)
    return text[:start] + body + text[end:]


def added_field(text: str, name: str, value: str, section: str) -> str:
    """Add one quoted field as the last line of a table's fields; every other byte stays."""
    blocks = list(re.finditer(r"(?m)^\[\[?([^\]\n]+)\]\]?[ \t]*(?:#.*)?$", text))
    found = [
        (index, match)
        for index, match in enumerate(blocks)
        if match.group(1) == section and not match.group(0).startswith("[[")
    ]
    require(len(found) == 1, "config section " + section)
    index, match = found[0]
    end = blocks[index + 1].start() if index + 1 < len(blocks) else len(text)
    body = text[match.end() : end]
    require(not re.search(r"(?m)^" + re.escape(name) + r"\s*=", body), "config field " + name)
    fields = list(re.finditer(r'(?m)^[A-Za-z0-9_]+\s*=\s*"[^"\n]*"[ \t]*(?:#.*)?$', body))
    at = match.end() + (fields[-1].end() if fields else 0)
    return text[:at] + f"\n{name} = {json.dumps(value)}" + text[at:]


def d1_fields(text: str, resources: dict) -> str:
    pattern = re.compile(r"(?ms)^\[\[d1_databases\]\][^\n]*\n(.*?)(?=^\[|\Z)")

    def replace(match: re.Match[str]) -> str:
        body = match.group(1)
        names = re.findall(r'^database_name\s*=\s*"([^"\n]+)"', body, re.MULTILINE)
        require(len(names) == 1 and names[0] in resources["d1_databases"], "D1 identity coverage")
        replacement = literal_field(body, "database_id", resources["d1_databases"][names[0]])
        return match.group(0)[: len(match.group(0)) - len(body)] + replacement

    return pattern.sub(replace, text)


def production_workers(root: Path) -> dict[str, list[str]]:
    result = {}
    for manifest in sorted(root.glob("*/app.toml")):
        data = read_public(manifest)
        for worker in data.get("workers", []):
            relative = worker.get("config")
            require(isinstance(relative, str), "production config path")
            path = PurePosixPath(relative)
            require(
                not path.is_absolute()
                and path.parts[0] == manifest.parent.name
                and path.name == "wrangler.toml"
                and "\\" not in relative
                and all(part and not part.startswith(".") for part in relative.split("/")),
                "production config path",
            )
            require(relative not in result, "production config path")
            labels = worker.get("hosts")
            require(
                isinstance(labels, list)
                and all(
                    isinstance(label, str)
                    and (label == "" or re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label))
                    for label in labels
                )
                and len(labels) == len(set(labels)),
                "production host labels",
            )
            result[relative] = labels
    require(bool(result), "production config coverage")
    return result


def worker_secret_manifests(root: Path) -> dict[str, dict]:
    """Per Worker that runs a script, the public secret manifest its deploy reads (written to
    tools/cloud-config/secrets/<worker>.json, a Bazel target of its own, so one Worker's declarations are a release
    input of that Worker only): its cloud_profile.worker_secret_specs entry. A Worker that borrows the owner identity
    (identity_from) also carries the source's declared names as `source`, so its deploy validates the source's map
    strictly without reading the source's manifest. An assets-only Worker (no `main` script, the static website) runs
    no code, has no deploy wrapper and may declare no secret: it gets no manifest.

    This lives here rather than in cloud_profile.py on purpose: cloud_profile is also an input of the VPS images'
    configuration and the installer (tools/vps-bootstrap), so a change there would release more than Workers."""
    specs, owner_machine = worker_secret_specs(root), owner_machine_secrets(root)
    scripts = {}
    for relative in production_workers(root):
        config = read_public(root / relative)
        scripts[config.get("name")] = "main" in config
    require(set(scripts) == set(specs), "worker secret manifest")
    manifests = {}
    for name, spec in specs.items():
        if not scripts[name]:
            require(
                not spec["required"] and not spec["optional"] and name not in owner_machine, "worker secret manifest"
            )
            continue
        manifest = dict(spec)
        source = spec.get("identity_from")
        if source is not None:
            manifest["source"] = {"required": specs[source]["required"], "optional": specs[source]["optional"]}
        manifests[name] = manifest
    return manifests


def access_connections(root: Path) -> dict[str, list[tuple[str, str]]]:
    """Each Worker's further Access connections (app.toml [[access]] rules of kind "connection"), in manifest order:
    (key, host label). catalog.py validates the rules in full; this reads only what generation writes."""
    result: dict[str, list[tuple[str, str]]] = {}
    for manifest in sorted(root.glob("*/app.toml")):
        for rule in read_public(manifest).get("access", []):
            if not isinstance(rule, dict) or rule.get("kind") != "connection":
                continue
            worker, key, label = rule.get("worker"), rule.get("key"), rule.get("host")
            if not (isinstance(worker, str) and isinstance(key, str)):
                fail("Access connection key")
            connection_vars(worker, key)
            if not (isinstance(label, str) and all(key != seen for rules in result.values() for seen, _ in rules)):
                fail("Access connection")
            result.setdefault(worker, []).append((key, label))
    return result


def route_fields(text: str, config: dict, hosts: list[str]) -> str:
    routes = config.get("routes", [])
    require(
        len(routes) == len(hosts) and all(route.get("custom_domain") is True for route in routes),
        "production route coverage",
    )
    if not routes:
        return text
    pattern = re.compile(r"(?ms)^routes\s*=\s*\[(.*?)\]")
    matches = list(pattern.finditer(text))
    require(len(matches) == 1, "production routes")
    match = matches[0]
    body = match.group(1)
    values = iter(hosts)
    require(len(re.findall(r'pattern\s*=\s*"[^"\n]+"', body)) == len(hosts), "production route patterns")
    body = re.sub(r'(pattern\s*=\s*)"[^"\n]+"', lambda item: item.group(1) + json.dumps(next(values)), body)
    return text[: match.start(1)] + body + text[match.end(1) :]


def identity_module(profile: dict, resources: dict) -> str:
    matches = {name + "-db": value for name, value in resources["d1_databases"].items()}
    require(not set(matches) & set(resources["durable_objects"]), "resource identity overlap")
    matches.update(resources["durable_objects"])
    rows = "\n".join(
        "  " + json.dumps(name) + ": " + json.dumps(value) + "," for name, value in sorted(matches.items())
    )
    return (
        "// Generated by tools/cloud-config/generate.py; public resource identifiers only.\n"
        "// Never imported by the UI or served by the public registry.\n"
        "export const OWNER_ZONE = " + json.dumps(profile["zone"]) + ";\n"
        "export const RESOURCE_IDENTITIES: Readonly<Record<string, string | null>> = {\n" + rows + "\n};\n"
    )


def platform_identity(profile: dict, resources: dict) -> str:
    """Public DNS identity only; account credentials remain Terraform variables."""
    values = {
        "platform_zone_id": resources["zone_id"],
        "platform_zone": profile["zone"],
        "fleet_hostname": profile["platform_hostname"],
        "platform_runtime_hostname": profile["vps"]["platform_runtime_host"],
        **(
            {"platform_services_hostname": profile["vps"]["platform_services_host"]}
            if "platform_services_host" in profile["vps"]
            else {}
        ),
        "platform_k3s_api_hostname": profile["vps"]["k3s_api_host"],
        "platform_access_team": profile["access_issuer"].removeprefix("https://").removesuffix(".cloudflareaccess.com"),
    }
    width = max(map(len, values))
    rows = "\n".join("  " + name.ljust(width) + " = " + json.dumps(value) for name, value in values.items())
    return (
        "# Generated by tools/cloud-config/generate.py; public DNS identity only.\n"
        "# Account credentials and private values remain sensitive Terraform variables.\n"
        "locals {\n" + rows + "\n}\n"
    )


def inventory_map(text: str, field: str, values: dict[str, str]) -> str:
    """Update one existing HCL inventory map without reformatting unrelated content."""
    pattern = re.compile(r"(?ms)(^  " + re.escape(field) + r"\s*=\s*\{\n)(.*?)(^  \})")
    matches = list(pattern.finditer(text))
    require(len(matches) == 1, "infra inventory " + field)
    match = matches[0]
    body = match.group(2)
    row = re.compile(r'(?m)^([ \t]*)"([^"\n]+)"([ \t]*=[ \t]*)"[^"\n]+"([^\n]*\n?)')
    seen: set[str] = set()

    width = max((len(json.dumps(name)) for name in values), default=0)

    def replace(item: re.Match[str]) -> str:
        name = item.group(2)
        require(name not in seen, "infra inventory " + field)
        seen.add(name)
        if name not in values:
            return ""
        return item.group(1) + json.dumps(name) + item.group(3) + json.dumps(values[name]) + item.group(4)

    body = row.sub(replace, body)
    body += "".join(
        "    " + json.dumps(name).ljust(width) + " = " + json.dumps(values[name]) + "\n"
        for name in sorted(set(values) - seen)
    )

    # HCL aligns contiguous entries; comments split the alignment groups.
    def align_group(group: re.Match[str]) -> str:
        lines = [line.split("=", 1) for line in group.group().splitlines()]
        width = max(len(key.strip()) for key, _ in lines)
        return "".join("    " + key.strip().ljust(width) + " = " + value.lstrip() + "\n" for key, value in lines)

    body = re.sub(r'(?m)(?:^    "[^"\n]+"[ \t]*=[^\n]*\n)+', align_group, body)
    return text[: match.start(2)] + body + text[match.end(2) :]


def infrastructure_ids(text: str, resources: dict) -> str:
    """Refresh public inventory locals; optional frozen applications may be absent in a fresh account."""
    for field in ("access_policy_ids", "access_app_ids"):
        require(field in resources, "resource inventory coverage")
    maps = {
        "access_policy_ids": {name.replace("-", "_"): value for name, value in resources["access_policy_ids"].items()},
        "access_app_ids": resources["access_app_ids"],
        "d1_database_ids": resources["d1_databases"],
    }
    for field, values in maps.items():
        text = inventory_map(text, field, values)
    standalone = resources.get("standalone_access_app_ids", {})
    for field, key in (("mail_hero_backup_app_id", "mail-hero-backup"), ("fleet_receipt_app_id", "fleet-receipt")):
        pattern = re.compile(r"(?m)^(  " + field + r'\s*=\s*)(?:"[^"\n]+"|null)([ \t]*(?:#.*)?$)')
        text, count = pattern.subn(r"\g<1>" + json.dumps(standalone.get(key)) + r"\g<2>", text)
        require(count == 1, "infra inventory " + field)
    return text


def application_files(root: Path, profile: dict) -> dict[str, str]:
    """App-owned deployment modules and public release configuration."""
    outputs = {}
    for app in vps_services(root):
        text = (root / app / "app.toml").read_text()
        outputs[f"{app}/app.toml"] = literal_field(text, "image", image_repository(profile, image_package(root, app)))
    # The apps that ask addresses somebody gave them (@ziyixi/worker-kit/public-url).
    for app in ("books", "watch"):
        if (root / app / "worker/src/index.ts").is_file():
            outputs[f"{app}/worker/src/deployment.ts"] = (
                "// Generated by tools/cloud-config/generate.py; deployment host policy only.\n"
                "export const OWN_SUFFIXES: readonly string[] = "
                + json.dumps([profile["zone"], profile["workers_dev_subdomain"] + ".workers.dev"])
                + ";\n"
            )
    if (root / "fleet/web/src").is_dir():
        github = "https://github.com/" + profile["repository"]
        outputs["fleet/web/src/deployment.ts"] = (
            "// Generated by tools/cloud-config/generate.py; public repair links only.\n"
            "export const ACTIONS_RECONCILE_URL = "
            + json.dumps(github + "/actions/workflows/personal-cloud-reconcile.yml")
            + ";\n"
            "export const REBUILD_DOC_URL = " + json.dumps(github + "/blob/main/docs/rebuild.md#host-recovery") + ";\n"
        )
    site_path = root / "website/content/site.config.ts"
    if site_path.is_file():
        site = site_path.read_text()
        site, count = re.subn(
            r'(canonicalOrigin:\s*)"[^"\n]+"',
            lambda match: match.group(1) + json.dumps("https://www." + profile["zone"]),
            site,
        )
        require(count == 1, "website canonical origin")
        outputs[site_path.relative_to(root).as_posix()] = site
    return outputs


def worker_replacements(name: str, profile: dict, hosts: list[str], variables: dict) -> dict[str, str]:
    """The profile-derived [vars] values a Worker's config may carry; only the vars it declares are written."""
    replacements = {
        "TODOFY_PUBLIC_HOST": "todofy." + profile["zone"],
        "TODOFY_HOOKS_HOSTS": "todofy-hooks." + profile["zone"] + ",daily." + profile["zone"],
        "HOME_URL": "https://home." + profile["zone"] + "/",
        "TASKS_PUBLIC_URL": "https://tasks." + profile["zone"],
        "GITHUB_REPOSITORY": profile["repository"],
        "CANONICAL_HOST": "www." + profile["zone"],
    }
    if "PUBLIC_HOST" in variables:
        require(bool(hosts), "public host route")
        replacements["PUBLIC_HOST"] = hosts[0]
    if name == "mail-hero":
        replacements["WEBHOOK_ALLOWED_HOSTS"] = "daily." + profile["zone"]
    services_host = profile["vps"].get("platform_services_host", profile["vps"]["platform_runtime_host"])
    if name == "model-router":
        replacements["CODEX_EXECUTOR_ORIGIN"] = "https://" + services_host
    if name == "newsletter-console":
        # Newsletter's read path on the data-plane tunnel host, gated by the console's own Access application, and
        # the public pages the console links to (Fleet for the host, Model Router for each model call's requests).
        replacements["NEWSLETTER_ORIGIN"] = "https://" + services_host
        replacements["FLEET_URL"] = "https://fleet." + profile["zone"] + "/"
        replacements["MODEL_ROUTER_URL"] = "https://models." + profile["zone"] + "/"
    if name == "fleet":
        # Fleet's Newsletter section links the console for runs, issues and the Notion backup.
        replacements["NEWSLETTER_URL"] = "https://news." + profile["zone"] + "/"
    return replacements


def generated_files(root: Path) -> dict[str, str]:
    profile, resources = load_profile(root), load_resources(root)
    outputs = {}
    used_audiences, used_databases = set(), set()
    connections = access_connections(root)
    for relative, labels in production_workers(root).items():
        path = root / relative
        config = read_public(path)
        require("env" not in config and "keep_vars" not in config, "sole production config")
        name = config.get("name")
        if not isinstance(name, str):
            fail("Worker name")
        text = literal_field(path.read_text(encoding="utf-8"), "account_id", resources["account_id"])
        hosts = [label + "." + profile["zone"] if label else profile["zone"] for label in labels]
        text = route_fields(text, config, hosts)
        variables = config.get("vars", {})
        replacements = worker_replacements(name, profile, hosts, variables)
        for variable, value in replacements.items():
            if variable in variables:
                text = literal_field(text, variable, value, "vars")
        if "ACCOUNT_ID" in variables:
            text = literal_field(text, "ACCOUNT_ID", resources["account_id"], "vars")
        if "ACCESS_ISSUER" in variables:
            text = literal_field(text, "ACCESS_ISSUER", profile["access_issuer"], "vars")
        if "ACCESS_AUDIENCE" in variables:
            require(name in resources["access_audiences"], "Access audience coverage")
            used_audiences.add(name)
            text = literal_field(text, "ACCESS_AUDIENCE", resources["access_audiences"][name], "vars")
        elif name in resources["access_audiences"]:
            # A new app's Worker has no ACCESS_AUDIENCE until the Infra apply that creates its Access application; the
            # exporter's record of that application's AUD adds it (README.md "Adding an app").
            used_audiences.add(name)
            text = added_field(text, "ACCESS_AUDIENCE", resources["access_audiences"][name], "vars")
        # Every page lets the owner's agent in but Personal MCP's, whose connections have their own machine identities.
        if "ACCESS_AGENT_TOKENS" in variables:
            require("ACCESS_AUDIENCE" in variables and name != "personal-mcp", "owner agent coverage")
            text = literal_field(text, "ACCESS_AGENT_TOKENS", resources.get("owner_agent_client_id", ""), "vars")
        elif "ACCESS_AUDIENCE" in variables and name != "personal-mcp" and "owner_agent_client_id" in resources:
            text = added_field(text, "ACCESS_AGENT_TOKENS", resources["owner_agent_client_id"], "vars")
        # A further connection's own host and audience (cloud_profile.connection_vars). Its audience exists only after
        # the Infra apply that creates its application: until the exporter records it the field stays empty, which names
        # no application (the deploy wrapper refuses a real deploy and infra_state.py's outputs check passes it over).
        for key, label in connections.pop(name, []):
            require(label in labels[1:], "Access connection host")
            host_var, audience_var = connection_vars(name, key)
            require(host_var in variables and audience_var in variables, "Access connection vars")
            text = literal_field(text, host_var, label + "." + profile["zone"] if label else profile["zone"], "vars")
            audience = resources["access_audiences"].get(key, "")
            if audience:
                used_audiences.add(key)
            text = literal_field(text, audience_var, audience, "vars")
        if name == "fleet":
            text = literal_field(text, "HOST_KEY", profile["vps"]["observer_node_key"], "vars")
        for database in config.get("d1_databases", []):
            used_databases.add(database.get("database_name"))
        text = d1_fields(text, resources)
        outputs[relative] = text
    # The VPS images bake these public policies at build time: the inference gateway its own, and Newsletter the console
    # application's (its console listener checks the assertion the console Worker forwards), which the console Worker's
    # own ACCESS_AUDIENCE takes too once it is deployed.
    for baked in ("codex-gateway", "newsletter-console"):
        if baked in resources["access_audiences"]:
            used_audiences.add(baked)
    require(not connections, "Access connection worker")
    require(used_audiences == set(resources["access_audiences"]), "Access audience coverage")
    # A new account records every database at once, one no Worker binds yet too (config/account-resources.toml).
    unbound = {item["name"] for item in read_public(root / "config/account-resources.toml").get("d1", [])}
    require(used_databases == set(resources["d1_databases"]) - unbound, "D1 identity coverage")
    outputs[IDENTITY_MODULE] = identity_module(profile, resources)
    outputs[PLATFORM_IDENTITY] = platform_identity(profile, resources)
    if (root / "tools/cloud-config").is_dir():
        for worker, manifest in worker_secret_manifests(root).items():
            outputs[SECRET_MANIFESTS + "/" + worker + ".json"] = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    outputs.update(application_files(root, profile))
    ids_path = root / "infra/ids.tf"
    if ids_path.is_file():
        outputs["infra/ids.tf"] = infrastructure_ids(ids_path.read_text(), resources)
    return outputs


def bootstrap_infra_files(root: Path) -> dict[str, str]:
    """Render only private bootstrap HCL before provider-assigned AUD/D1 identities exist."""
    sys.path.insert(0, str(REPO / "tools/service-catalog"))
    from catalog import access_file, load_catalog

    profile, resources = load_profile(root), load_resources(root)
    resources = {**resources, **{field: resources.get(field, {}) for field in ("access_policy_ids", "access_app_ids")}}
    catalog = load_catalog(root, bootstrap=True)
    return {
        PLATFORM_IDENTITY: platform_identity(profile, resources),
        "infra/ids.tf": infrastructure_ids((root / "infra/ids.tf").read_text(), resources),
        "infra/access.tf": access_file(catalog),
    }


def extra(root: Path, outputs: dict[str, str]) -> list[str]:
    """Generated secret manifests that no output names any more (their Worker is gone or runs no script)."""
    directory = root / SECRET_MANIFESTS
    if not directory.is_dir():
        return []
    return sorted(
        relative
        for path in directory.iterdir()
        if path.name.endswith(".json") and (relative := path.relative_to(root).as_posix()) not in outputs
    )


def check(root: Path, outputs: dict[str, str]) -> list[str]:
    return [
        relative
        for relative, text in outputs.items()
        if not (root / relative).is_file()
        or (root / relative).is_symlink()
        or (root / relative).read_text(encoding="utf-8") != text
    ] + extra(root, outputs)


def write(root: Path, outputs: dict[str, str]) -> list[str]:
    stale = check(root, outputs)
    for relative in stale:
        path = root / relative
        require(not path.is_symlink() and not any(parent.is_symlink() for parent in path.parents), relative)
        if relative not in outputs:
            path.unlink()
            continue
        require(path.parent.is_dir(), relative)
        fd, temporary = tempfile.mkstemp(prefix=".cloud-config-", dir=path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(outputs[relative])
            os.chmod(temporary, path.stat().st_mode & 0o777 if path.exists() else 0o644)
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    return stale


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Reject stale files without writing")
    args = parser.parse_args(argv)
    try:
        outputs = generated_files(REPO)
        stale = check(REPO, outputs)
        if args.check and stale:
            print("Cloud configuration is stale: " + ", ".join(stale), file=sys.stderr)
            return 1
        if not args.check:
            write(REPO, outputs)
        print("Cloud configuration: " + ("checked" if args.check else "generated") + f" {len(outputs)} files")
        return 0
    except (ProfileError, OSError) as error:
        print(
            str(error) if isinstance(error, ProfileError) else "Cannot access cloud configuration files",
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
