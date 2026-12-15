"""Finds and checks the host intent main's CI signed for the platform release's commit: the first step of Deploy's host
converge job (deploy.yml `host-converge`), before tools/vps-release/host_converge.py hands it to the release daemon.

  python3 tools/deploy-state/host_input.py --source SHA --out DIR --github-output FILE

SOURCE is the commit Deploy's platform release ran (the record's `platform_source`), which main's CI signed in its own
run: the intent is the `vps-host-intent-<SOURCE>` artifact of main's newest green CI run (a push or a dispatch) at
SOURCE that still holds it (vps-host.yml's intent job uploaded it). Before the job uses it, it checks again, trusting
nothing the artifact says:

- the intent is canonical (bundle_tar.intent renders the same bytes from its fields), names SOURCE and this
  repository's numeric ID (GITHUB_REPOSITORY_ID);
- the token is a compact JWS whose audience is `host-converge-v1:<SHA-256 of the intent>` (its signature is root's to
  check, against GitHub's keys);
- the tag `vps-bundle-<SOURCE>` of the public platform package, read anonymously, is an image of the bundle's shape
  whose one layer is exactly the intent's bundle digest and size;
- that image, pinned by its manifest digest, has main's CI build provenance for SOURCE (gh attestation verify, the
  signer `.github/workflows/ci.yml` on `refs/heads/main`), as Deploy checks the service images.

Then it writes `intent.json` (the intent's bytes) and `token` to DIR and `found=true`; otherwise `found=false` and one
code: a notice for HOST_INTENT_NOT_FOUND (the commit's CI run signed no intent: before the host converge, or the run
built no bundle), a warning for every other. It always exits 0: the job never fails Deploy.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import io
import json
import os
import re
import subprocess
import sys
import zipfile
from collections.abc import Callable
from pathlib import Path

import bundle_tar
import desired
import releases
import state
from api import Api, Reader, ReleaseError

ARTIFACT = "vps-host-intent-"
TAG = "vps-bundle-"
RUNS_PAGE = 20  # CI runs at one commit: its push, and the dispatches of the same commit
LATEST_RUNS_PAGE = 30  # newest main CI runs scanned by host-arm for the latest signed bundle
EVENTS = frozenset({"push", "workflow_dispatch"})
FILES = frozenset({"intent.json", "token"})
MAX_FILE_BYTES = 16384
TOKEN = re.compile(r"[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+")
MAX_TOKEN_BYTES = 8192
INTENT_KEYS = frozenset(
    {"bundle_bytes", "bundle_sha256", "epoch", "repository_id", "schema_version", "sequence", "source_sha"}
)
TITLE = "VPS host converge"
ARM_TITLE = "VPS host arm"
Download = Callable[[str], bytes]
Ancestor = Callable[[str, str], bool]


class InputError(ValueError):
    """A fixed code safe for the public log."""


def green_runs(api: Reader, repository: str, source: str) -> list[dict]:
    """main's green CI runs at `source` (a push or a dispatch), newest first."""
    path = f"/repos/{repository}/actions/workflows/{desired.CI_WORKFLOW}/runs?head_sha={source}&per_page={RUNS_PAGE}"
    runs = [
        run
        for run in state.read_list(api, path, "workflow_runs")
        if run.get("head_sha") == source
        and run.get("head_branch") == "main"
        and run.get("event") in EVENTS
        and run.get("conclusion") == "success"
        and type(run.get("id")) is int
    ]
    return sorted(runs, key=lambda run: run["id"], reverse=True)


def main_green_runs(api: Reader, repository: str) -> list[dict]:
    """main's newest green CI runs (push or dispatch, without a status filter), newest first."""
    path = f"/repos/{repository}/actions/workflows/{desired.CI_WORKFLOW}/runs?branch=main&per_page={LATEST_RUNS_PAGE}"
    runs = [
        run
        for run in state.read_list(api, path, "workflow_runs")
        if isinstance(run.get("head_sha"), str)
        and desired.SHA.fullmatch(run["head_sha"])
        and run.get("head_branch") == "main"
        and run.get("event") in EVENTS
        and run.get("conclusion") == "success"
        and type(run.get("id")) is int
    ]
    return sorted(runs, key=lambda run: run["id"], reverse=True)


def _is_ancestor(older: str, newer: str) -> bool:
    if older == newer:
        return True
    result = subprocess.run(
        ["git", "merge-base", "--is-ancestor", older, newer],
        capture_output=True,
        check=False,
    )
    return result.returncode == 0


def run_artifact(api: Reader, repository: str, run_id: int, source: str, download: Download) -> dict[str, bytes] | None:
    """The run's unexpired `vps-host-intent-<source>` files, or None when that run uploaded none."""
    path = f"/repos/{repository}/actions/runs/{run_id}/artifacts?name={ARTIFACT}{source}"
    found = [item for item in state.read_list(api, path, "artifacts") if not item.get("expired")]
    if not found:
        return None
    if type(found[0].get("id")) is not int:
        raise InputError("HOST_INTENT_ARTIFACT_INVALID")
    archive = download(f"/repos/{repository}/actions/artifacts/{found[0]['id']}/zip")
    try:
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            names = bundle.namelist()
            if set(names) != FILES or len(names) != len(FILES):
                raise InputError("HOST_INTENT_ARTIFACT_INVALID")
            if any(bundle.getinfo(name).file_size > MAX_FILE_BYTES for name in names):
                raise InputError("HOST_INTENT_ARTIFACT_INVALID")
            return {name: bundle.read(name) for name in names}
    except (zipfile.BadZipFile, OSError, KeyError):
        raise InputError("HOST_INTENT_ARTIFACT_INVALID") from None


def artifact(api: Reader, repository: str, source: str, download: Download) -> tuple[int, dict[str, bytes]]:
    """The newest green run's intent artifact: (run id, its files). HOST_INTENT_NOT_FOUND when none holds one."""
    for run in green_runs(api, repository, source):
        files = run_artifact(api, repository, run["id"], source, download)
        if files is not None:
            return run["id"], files
    raise InputError("HOST_INTENT_NOT_FOUND")


def checked_intent(files: dict[str, bytes], source: str, repository_id: str) -> dict[str, object]:
    """The intent's fields, once its bytes are canonical, it names this commit and repository, and the token is for
    it."""
    raw = files["intent.json"]
    try:
        fields = json.loads(raw)
        if not isinstance(fields, dict) or set(fields) != INTENT_KEYS or fields.pop("schema_version") != 1:
            raise InputError("HOST_INTENT_ARTIFACT_INVALID")
        if bundle_tar.intent(**fields) != raw:
            raise InputError("HOST_INTENT_ARTIFACT_INVALID")
    except (ValueError, TypeError, AttributeError, bundle_tar.BundleTarError):
        raise InputError("HOST_INTENT_ARTIFACT_INVALID") from None
    if fields["source_sha"] != source:
        raise InputError("HOST_INTENT_SOURCE_MISMATCH")
    if fields["repository_id"] != repository_id:
        raise InputError("HOST_INTENT_REPOSITORY_MISMATCH")
    token = files["token"].decode("ascii", "replace")
    match = TOKEN.fullmatch(token)
    if match is None or len(token) > MAX_TOKEN_BYTES:
        raise InputError("HOST_INTENT_TOKEN_INVALID")
    try:
        claims = json.loads(base64.urlsafe_b64decode(match[1] + "=" * (-len(match[1]) % 4)))
    except (ValueError, binascii.Error):
        raise InputError("HOST_INTENT_TOKEN_INVALID") from None
    if not isinstance(claims, dict) or claims.get("aud") != bundle_tar.audience(raw):
        raise InputError("HOST_INTENT_TOKEN_MISMATCH")
    return fields


def checked_image(
    repository: str,
    fields: dict[str, object],
    *,
    read: Callable[[str, str], tuple[str, dict[str, object]]] | None = None,
    verify: Callable[[str, str, str], bool] | None = None,
) -> str:
    """The bundle image the intent names, pinned by its manifest digest: its one layer is the intent's bundle, and
    main's CI attested it for the intent's commit."""
    name = f"{repository.lower()}-platform"
    source = str(fields["source_sha"])
    read, verify = read or desired.registry_manifest, verify or desired.attested
    try:
        digest, manifest = read(name, TAG + source)
    except desired.DesiredError as error:
        missing = str(error) == "DEPLOY_IMAGE_MISSING"
        raise InputError("BUNDLE_IMAGE_MISSING" if missing else "BUNDLE_IMAGE_UNREADABLE") from None
    layers = manifest.get("layers") if desired.bundle_shaped(manifest) else None
    layer = layers[0] if isinstance(layers, list) else {}
    if (layer.get("digest"), layer.get("size")) != (f"sha256:{fields['bundle_sha256']}", fields["bundle_bytes"]):
        raise InputError("BUNDLE_IMAGE_MISMATCH")
    image = f"{desired.REGISTRY}/{name}@{digest}"
    if not verify(repository, image, source):
        raise InputError("BUNDLE_ATTESTATION_UNVERIFIED")
    return image


def _repo_context(environ: dict[str, str]) -> tuple[str, str]:
    repository = environ.get("GITHUB_REPOSITORY", "")
    repository_id = environ.get("GITHUB_REPOSITORY_ID", "")
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository) or not re.fullmatch(r"[1-9][0-9]{0,19}", repository_id):
        raise InputError("HOST_INPUT_INVALID")
    return repository, repository_id


def find(
    environ: dict[str, str], source: str, download: Download | None = None, api: Reader | None = None
) -> tuple[dict[str, bytes], dict[str, object]]:
    """The checked intent's files, and what the log names: the run, the commit's place and the pinned bundle image."""
    repository, repository_id = _repo_context(environ)
    if not desired.SHA.fullmatch(source):
        raise InputError("HOST_INPUT_INVALID")
    api = api or Api("github", environ.get("GITHUB_TOKEN", ""))
    run, files = artifact(api, repository, source, download or releases.bounded_reads(120)[1])
    fields = checked_intent(files, source, repository_id)
    image = checked_image(repository, fields)
    return files, {"run": run, "sequence": fields["sequence"], "image": image}


def find_latest_bundle(
    environ: dict[str, str],
    head: str = "",
    *,
    download: Download | None = None,
    api: Reader | None = None,
    ancestor: Ancestor | None = None,
) -> dict[str, object]:
    """Newest green main CI run (at or behind `head`) with a verified signed intent and attested bundle image."""
    repository, repository_id = _repo_context(environ)
    if head and not desired.SHA.fullmatch(head):
        raise InputError("HOST_INPUT_INVALID")
    api = api or Api("github", environ.get("GITHUB_TOKEN", ""))
    read_zip = download or releases.bounded_reads(120)[1]
    check_ancestor = ancestor or _is_ancestor
    for run in main_green_runs(api, repository):
        source = str(run["head_sha"])
        if head and not check_ancestor(source, head):
            continue
        files = run_artifact(api, repository, run["id"], source, read_zip)
        if files is None:
            continue
        fields = checked_intent(files, source, repository_id)
        image = checked_image(repository, fields)
        return {"run": run["id"], "source": source, "sequence": fields["sequence"], "image": image}
    raise InputError("HOST_INTENT_NOT_FOUND")


def _run_latest_bundle(
    args: argparse.Namespace,
    environ: dict[str, str],
    download: Download | None,
    api: Reader | None,
    ancestor: Ancestor | None,
) -> int:
    outputs: dict[str, str] = {"found": "false"}
    code = ""
    result: dict[str, object]
    try:
        found = find_latest_bundle(environ, args.head or "", download=download, api=api, ancestor=ancestor)
        outputs = {
            "found": "true",
            "image": str(found["image"]),
            "source": str(found["source"]),
            "sequence": str(found["sequence"]),
        }
        result = {"status": "found", **found}
    except InputError as error:
        code = str(error)
        result = {"status": "failed", "code": code}
    except (ReleaseError, OSError, ValueError, KeyError):
        code = "HOST_INTENT_LOOKUP_UNAVAILABLE"
        result = {"status": "failed", "code": code}
    if code:
        print(f"::error title={ARM_TITLE}::{code}", flush=True)
    print(json.dumps({"event": "vps_host_arm_input", **result}, sort_keys=True), flush=True)
    with args.github_output.open("a", encoding="utf-8") as handle:
        handle.writelines(f"{key}={value}\n" for key, value in sorted(outputs.items()))
    return 1 if code else 0


def main(
    argv: list[str] | None = None,
    environ: dict[str, str] | None = None,
    download: Download | None = None,
    api: Reader | None = None,
    ancestor: Ancestor | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--source", help="the commit Deploy's platform release ran")
    parser.add_argument("--out", type=Path, help="where intent.json and token go")
    parser.add_argument("--latest-bundle", action="store_true", help="select the newest attested bundle on main")
    parser.add_argument("--head", default="", help="upper-bound main commit for --latest-bundle")
    parser.add_argument("--github-output", type=Path, required=True)
    args = parser.parse_args(argv)
    environ = dict(os.environ) if environ is None else environ
    if args.latest_bundle:
        return _run_latest_bundle(args, environ, download, api, ancestor)
    if not args.source or args.out is None:
        parser.error("--source and --out are required unless --latest-bundle is set")
    try:
        files, found = find(environ, args.source, download, api)
        args.out.mkdir(parents=True, exist_ok=True)
        for name, body in files.items():
            (args.out / name).write_bytes(body)
        result: dict[str, object] = {"status": "found", **found}
        code = ""
    except InputError as error:
        code = str(error)
    except (ReleaseError, OSError, ValueError, KeyError):  # a listing, a download or its size bound, GH_TOKEN unset
        code = "HOST_INTENT_LOOKUP_UNAVAILABLE"
    if code:
        result = {"status": "skipped", "code": code}
        level = "notice" if code == "HOST_INTENT_NOT_FOUND" else "warning"
        print(f"::{level} title={TITLE}::{code}", flush=True)
    print(json.dumps({"event": "vps_host_input", "source": args.source, **result}, sort_keys=True), flush=True)
    with args.github_output.open("a", encoding="utf-8") as handle:
        handle.write(f"found={'false' if code else 'true'}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
