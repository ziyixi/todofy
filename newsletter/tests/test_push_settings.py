"""Offline tests for Newsletter's signed Flux settings artifact helper."""

from __future__ import annotations

import base64
import hashlib
import importlib.util as util
import io
import json
import pathlib
import re
import tarfile
import tomllib
import types
import unittest.mock as mock

import pytest
import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
OLD = "a" * 40
NEW = "b" * 40
PR = "c" * 40
IMAGE = "sha256:" + "2" * 64
RUNNING = "sha256:" + "5" * 64
SECRET = "synthetic-private-token-never-print"
BUNDLE = {
    "revision": NEW,
    "digest": "sha256:" + "3" * 64,
    "files": {"editorial.yaml": "max_deep: 2\n"},
}
PREVIOUS = {**BUNDLE, "revision": OLD, "digest": "sha256:" + "4" * 64}
TEMPLATE = (
    "apiVersion: kustomize.config.k8s.io/v1beta1\n"
    "kind: Kustomization\n"
    "namespace: personal-cloud\n"
    "configMapGenerator:\n"
    "  - name: settings-newsletter\n"
    "    files:\n"
    "      - bundle.json\n"
    "    options:\n"
    "      disableNameSuffixHash: true\n"
)


@pytest.fixture
def helper():
    spec = util.spec_from_file_location(
        "offline_push_settings", ROOT / "scripts/push_settings.py"
    )
    assert spec is not None and spec.loader is not None
    module = util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def encoded(value: object) -> dict[str, str]:
    raw = base64.encodebytes(json.dumps(value).encode()).decode()
    return {"type": "file", "encoding": "base64", "content": raw}


def run_record(engine: str, **overrides: object) -> dict[str, object]:
    return {
        "head_sha": engine,
        "id": int(engine[:8], 16),
        "conclusion": "success",
        "event": "push",
        "head_branch": "main",
        **overrides,
    }


def api_fixture(
    *,
    current: str = NEW,
    runs: list[dict[str, object]] | None = None,
    differences: dict[str, object] | None = None,
    ledger: object = None,
) -> types.SimpleNamespace:
    calls: list[tuple[str, dict[str, object]]] = []
    differences = differences or {}
    if ledger is None:
        ledger = encoded(
            {"units": {"newsletter": {"images": {"newsletter": RUNNING}}}}
        )

    def get(path: str, **kwargs: object) -> object:
        calls.append((path, kwargs))
        if path.startswith("/actions/workflows/ci.yml/runs?"):
            return {
                "workflow_runs": runs if runs is not None else [run_record(OLD)]
            }
        if path.startswith("/actions/runs/"):
            return {
                "jobs": [{"name": "newsletter image", "conclusion": "success"}]
            }
        if path.startswith("/compare/"):
            return differences.get(
                path,
                {
                    "status": "ahead",
                    "files": [
                        {"filename": "newsletter/content-config/editorial.yaml"}
                    ],
                },
            )
        if path == "/contents/releases.json?ref=deploy-state":
            return ledger
        raise AssertionError(f"unexpected GET {path}")

    return types.SimpleNamespace(
        main=mock.Mock(return_value=current),
        get=mock.Mock(side_effect=get),
        calls=calls,
    )


@pytest.mark.parametrize(
    ("event_name", "event"),
    [
        ("push", {"ref": "refs/heads/main"}),
        ("schedule", {}),
        ("workflow_dispatch", {}),
    ],
)
def test_plan_accepts_main_push_schedule_and_dispatch(
    helper, event_name, event
):
    api = api_fixture()
    assert helper.plan(api, event_name, event) == {
        "ready": "true",
        "revision": NEW,
        "engine_sha": OLD,
        "running": RUNNING,
    }


@pytest.mark.parametrize(
    ("event_name", "event"),
    [
        ("push", {"ref": "refs/heads/feature"}),
        ("pull_request", {"ref": "refs/heads/main"}),
        ("pull_request_target", {"ref": "refs/heads/main"}),
    ],
)
def test_plan_rejects_untrusted_events(helper, event_name, event):
    api = api_fixture()
    with pytest.raises(helper.SettingsError):
        helper.plan(api, event_name, event)
    api.get.assert_not_called()


def test_plan_defers_when_engine_changed_after_last_tested_run(helper):
    api = api_fixture(
        differences={
            f"/compare/{OLD}...{NEW}": {
                "status": "ahead",
                "files": [
                    {"filename": "newsletter/src/newsletter/content_config.py"}
                ],
            }
        }
    )
    assert helper.plan(api, "schedule", {}) == {
        "ready": "false",
        "reason": "candidate_engine_ci_required",
    }


@pytest.fixture
def validated(tmp_path):
    validated_dir = tmp_path / "validated"
    validated_dir.mkdir()
    raw = json.dumps(BUNDLE).encode()
    (validated_dir / "bundle.json").write_bytes(raw)
    (validated_dir / "validation.json").write_text(
        json.dumps(
            {
                "revision": NEW,
                "engine_sha": OLD,
                "image_id": IMAGE,
                "bundle_sha256": hashlib.sha256(raw).hexdigest(),
            }
        ),
        encoding="utf-8",
    )
    template_dir = tmp_path / "template"
    template_dir.mkdir()
    (template_dir / "kustomization.yaml").write_text(TEMPLATE, encoding="utf-8")
    return validated_dir, template_dir


def test_stage_writes_only_template_and_exact_validated_bundle(
    helper, tmp_path, validated
):
    validated_dir, template_dir = validated
    output = tmp_path / "staged"
    api = api_fixture(current=NEW)
    assert helper.stage(api, NEW, validated_dir, template_dir, output) is True
    assert sorted(p.name for p in output.iterdir()) == [
        "bundle.json",
        "kustomization.yaml",
    ]
    assert (output / "bundle.json").read_bytes() == (
        validated_dir / "bundle.json"
    ).read_bytes()
    assert (output / "kustomization.yaml").read_bytes() == (
        template_dir / "kustomization.yaml"
    ).read_bytes()


def test_stage_skips_when_current_artifact_matches_content_and_template(
    helper, tmp_path, validated
):
    validated_dir, template_dir = validated
    current_dir = tmp_path / "current"
    current_dir.mkdir()
    (current_dir / "kustomization.yaml").write_text(TEMPLATE, encoding="utf-8")
    (current_dir / "bundle.json").write_text(
        json.dumps(PREVIOUS), encoding="utf-8"
    )
    output = tmp_path / "staged"
    api = api_fixture(current=NEW)
    assert (
        helper.stage(
            api,
            NEW,
            validated_dir,
            template_dir,
            output,
            current_dir=current_dir,
        )
        is False
    )
    assert not output.exists()


def test_stage_publishes_when_bundle_or_template_changes(
    helper, tmp_path, validated
):
    validated_dir, template_dir = validated
    current_dir = tmp_path / "current"
    current_dir.mkdir()
    (current_dir / "kustomization.yaml").write_text(TEMPLATE, encoding="utf-8")
    (current_dir / "bundle.json").write_text(
        json.dumps({**PREVIOUS, "files": {"editorial.yaml": "max_deep: 1\n"}}),
        encoding="utf-8",
    )
    output = tmp_path / "staged"
    api = api_fixture(current=NEW)
    assert (
        helper.stage(
            api,
            NEW,
            validated_dir,
            template_dir,
            output,
            current_dir=current_dir,
        )
        is True
    )
    assert output.is_dir()


def test_stage_skips_stale_revision_when_newer_config_is_on_main(
    helper, tmp_path, validated
):
    validated_dir, template_dir = validated
    output = tmp_path / "staged"
    api = api_fixture(
        current=PR,
        differences={
            f"/compare/{NEW}...{PR}": {
                "status": "ahead",
                "files": [
                    {"filename": "newsletter/content-config/models.yaml"}
                ],
            }
        },
    )
    assert helper.stage(api, NEW, validated_dir, template_dir, output) is False
    assert not output.exists()


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("revision", OLD),
        ("engine_sha", "main"),
        ("image_id", "service:latest"),
        ("bundle_sha256", "0" * 64),
    ],
)
def test_stage_rejects_tampered_validation_receipt(
    helper, tmp_path, validated, field, value
):
    validated_dir, template_dir = validated
    receipt = json.loads((validated_dir / "validation.json").read_text())
    receipt[field] = value
    (validated_dir / "validation.json").write_text(
        json.dumps(receipt), encoding="utf-8"
    )
    api = api_fixture(current=NEW)
    with pytest.raises(helper.SettingsError):
        helper.stage(api, NEW, validated_dir, template_dir, tmp_path / "staged")


def test_settings_workflow_grants_only_scoped_flux_artifact_permissions():
    path = ROOT.parent / ".github/workflows/settings.yml"
    flow = yaml.load(path.read_text(encoding="utf-8"), Loader=yaml.BaseLoader)
    assert "newsletter/content-config/**" in flow["on"]["push"]["paths"]
    assert flow["permissions"] == {"contents": "read"}
    jobs = flow["jobs"]
    assert "permissions" not in jobs["model-router"]
    assert "permissions" not in jobs["home"]
    assert jobs["newsletter-validate"]["permissions"] == {
        "contents": "read",
        "actions": "read",
    }
    assert jobs["newsletter-publish"]["permissions"] == {
        "contents": "read",
        "packages": "write",
        "id-token": "write",
        "attestations": "write",
    }
    validate_step = next(
        step
        for step in jobs["newsletter-validate"]["steps"]
        if step.get("id") == "validate"
    )
    assert set(validate_step["env"]) == {"ENGINE_SHA", "REVISION", "RUNNING"}
    assert "secrets." not in json.dumps(jobs["newsletter-validate"])
    assert "secrets." not in json.dumps(jobs["newsletter-publish"])


def test_extract_bundle_from_layer_reads_regular_bundle_only(helper):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as archive:
        raw = json.dumps(BUNDLE).encode()
        info = tarfile.TarInfo("bundle.json")
        info.size = len(raw)
        archive.addfile(info, io.BytesIO(raw))
    assert (
        json.loads(helper._extract_bundle_from_layer(buf.getvalue())) == BUNDLE
    )

    empty = io.BytesIO()
    with tarfile.open(fileobj=empty, mode="w:gz"):
        pass
    with pytest.raises(helper.SettingsError, match=r"lacks bundle\.json"):
        helper._extract_bundle_from_layer(empty.getvalue())


def test_every_published_image_passed_the_gate_on_main(helper):
    # compatible_engine finds a published image by this job's name and takes
    # it as tested.
    flow = yaml.load(
        (ROOT.parent / ".github/workflows/ci.yml").read_text(encoding="utf-8"),
        Loader=yaml.BaseLoader,
    )
    jobs = flow["jobs"]
    assert jobs["newsletter-image"]["name"] == helper.PUBLISH_JOB
    publishers = {
        name: job
        for name, job in jobs.items()
        if any(
            step.get("uses") == "./.github/actions/publish-image"
            for step in job.get("steps", [])
        )
    }
    assert "newsletter-image" in publishers
    for name, job in publishers.items():
        assert "gate" in job["needs"], name
        assert "||" not in job["if"], name
        assert "needs.gate.result == 'success'" in job["if"], name
        assert "github.ref == 'refs/heads/main'" in job["if"], name


def test_every_locked_python_file_has_a_checksum():
    # uv writes the checksums, but Bazel installs a file whose checksum was
    # lost from the lock without a word.
    lock = tomllib.loads((ROOT.parent / "uv.lock").read_text())
    files = [
        (package["name"], item.get("hash", ""))
        for package in lock["package"]
        for item in [*package.get("wheels", []), package.get("sdist", {})]
        if item
    ]
    assert files
    assert [
        name
        for name, digest in files
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest)
    ] == []
