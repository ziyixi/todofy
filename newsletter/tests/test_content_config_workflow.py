"""Offline publication tests using synthetic API and Docker responses."""

from __future__ import annotations

import base64
import hashlib
import http.client as http_client
import importlib.util as util
import io
import json
import os
import pathlib
import re
import subprocess
import tomllib
import types
import unittest.mock as mock
import urllib.error as urllib_error

import pytest
import yaml

ROOT = pathlib.Path(__file__).resolve().parents[1]
OLD = "a" * 40
NEW = "b" * 40
PR = "c" * 40
PARENT = "d" * 40
BLOB = "e" * 40
TREE = "f" * 40
COMMIT = "1" * 40
IMAGE = "sha256:" + "2" * 64
SECRET = "synthetic-private-token-never-print"
BUNDLE = {
    "revision": NEW,
    "digest": "sha256:" + "3" * 64,
    "synthetic": "image-validated artifact",
}
# The same content built from an older main commit.
PREVIOUS = {**BUNDLE, "revision": OLD, "digest": "sha256:" + "4" * 64}


@pytest.fixture
def release():
    spec = util.spec_from_file_location(
        "offline_content_release", ROOT / "scripts/publish_content_config.py"
    )
    module = util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_workflow(name: str) -> dict:
    # BaseLoader keeps GitHub's `on` key and every scalar as written.
    path = ROOT.parent / ".github/workflows" / name
    return yaml.load(path.read_text(), Loader=yaml.BaseLoader)


def encoded(bundle: object) -> dict:
    content = base64.encodebytes(json.dumps(bundle).encode()).decode()
    return {"type": "file", "encoding": "base64", "content": content}


@pytest.mark.parametrize(
    ("published", "refused", "code"),
    [(True, True, 1), (True, False, 0), (False, False, 0)],
)
def test_candidate_reads_the_configuration_in_force(
    release, monkeypatch, capsys, published, refused, code
):
    calls = []

    def read(_, method, path, **options):
        assert method == "GET" and options["missing"]
        if path == "/git/ref/heads/published" and not published:
            return None
        assert path == "/contents/bundle.json?ref=published"
        return encoded(BUNDLE) if published else None

    def docker(arguments):
        if arguments[1:3] == ["image", "inspect"]:
            assert arguments[-1] == f"newsletter-ci:{NEW}"
            return json.dumps(
                {"id": IMAGE, "os": "linux", "architecture": "amd64"}
            )
        calls.append(arguments)
        assert IMAGE in arguments and arguments[-3:] == [
            "validate",
            "--bundle",
            "/out/bundle.json",
        ]
        assert arguments[arguments.index("--network") + 1] == "none"
        mount = arguments[arguments.index("--mount") + 1]
        folder = pathlib.Path(mount.split("src=")[1].split(",dst=")[0])
        assert json.loads((folder / "bundle.json").read_text()) == BUNDLE
        if refused:
            raise release.RefusedError(SECRET)
        return ""

    monkeypatch.setattr(release.GitHub, "request", read)
    monkeypatch.setattr(release, "command", docker)
    monkeypatch.setattr(release, "run_container", docker)
    monkeypatch.setenv("GITHUB_REPOSITORY", "owner/example")
    monkeypatch.setenv("GITHUB_TOKEN", SECRET)
    monkeypatch.setattr(
        release.sys,
        "argv",
        [
            "publish_content_config.py",
            "in-force",
            "--image",
            f"newsletter-ci:{NEW}",
        ],
    )
    assert release.main() == code
    assert len(calls) == int(published)
    captured = capsys.readouterr()
    assert SECRET not in captured.out + captured.err
    if refused:
        assert "configuration in force" in captured.err
    if not published:
        assert "::notice::" in captured.out


def test_ci_checks_candidate_readers_before_release():
    jobs = load_workflow("ci.yml")["jobs"]
    steps = jobs["artifacts"]["steps"]
    built = next(
        i
        for i, step in enumerate(steps)
        if step.get("uses") == "./.github/actions/build-image"
    )
    check = steps[built + 1]
    assert check["if"] == "matrix.kind == 'image' && matrix.app == 'newsletter'"
    assert "in-force" in check["run"] and "newsletter-ci:" in check["run"]
    assert set(check["env"]) == {"GITHUB_TOKEN"}
    budget = next(
        step
        for step in jobs["changes"]["steps"]
        if "ROUTER_BASE_BUDGET" in step.get("run", "")
    )
    assert "model-router/worker/src/budget.ts" in budget["run"]
    assert "model-router/settings/budget.json" in budget["run"]
    assert "//model-router/worker/test:settings_test" in budget["run"]


def run_record(engine: str, **overrides) -> dict:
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
    runs: list | None = None,
    differences: dict | None = None,
    unpublished: tuple[str, ...] = (),
):
    calls = []
    differences = differences or {}
    unpublished_ids = {run_record(commit)["id"] for commit in unpublished}

    def request(method, path, value=None, **kwargs):
        calls.append((method, path, value, kwargs))
        if path.startswith("/actions/workflows/ci.yml/runs?"):
            return {
                "workflow_runs": runs if runs is not None else [run_record(OLD)]
            }
        if path.startswith("/actions/runs/"):
            return {
                "jobs": [
                    {
                        "name": "newsletter image",
                        "conclusion": "skipped"
                        if int(path.split("/")[3]) in unpublished_ids
                        else "success",
                    }
                ]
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
        raise AssertionError("unexpected API request")

    return types.SimpleNamespace(
        main=mock.Mock(return_value=current),
        request=mock.Mock(side_effect=request),
        calls=calls,
    )


@pytest.mark.parametrize(
    "event_name,event",
    [
        ("workflow_dispatch", {}),
        ("workflow_run", {"workflow_run": run_record(OLD)}),
        ("push", {"ref": "refs/heads/main", "after": NEW}),
    ],
)
def test_config_only_publication_reuses_successful_ancestor_engine(
    release, event_name, event
):
    api = api_fixture()
    assert release.plan(api, event_name, event) == {
        "ready": "true",
        "revision": NEW,
        "engine_sha": OLD,
    }
    assert all(method == "GET" for method, *_ in api.calls)


@pytest.mark.parametrize(
    "file",
    [
        {"filename": "newsletter/src/newsletter/service.py"},
        {
            "filename": "newsletter/content-config/copied.py",
            "previous_filename": "newsletter/src/newsletter/program.py",
        },
        {
            "filename": "newsletter/content-config/anything",
            "previous_filename": None,
        },
        {"filename": "newsletter/content-config-fake/editorial.yaml"},
        {"filename": "newsletter/pyproject.toml"},
        None,
    ],
)
def test_mixed_change_cannot_misrepresent_engine_changes_as_config_only(
    release, file
):
    api = api_fixture(
        differences={
            f"/compare/{OLD}...{NEW}": {"status": "ahead", "files": [file]}
        }
    )
    assert release.plan(api, "workflow_dispatch", {}) == {
        "ready": "false",
        "reason": "candidate_engine_ci_required",
    }
    assert not any("/actions/runs/" in path for _, path, *_ in api.calls)


def test_main_engine_change_waits_for_its_own_successful_ci(release):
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
    assert release.plan(api, "workflow_dispatch", {})["ready"] == "false"
    api = api_fixture(runs=[run_record(NEW)])
    assert release.plan(
        api, "workflow_run", {"workflow_run": run_record(NEW)}
    ) == {
        "ready": "true",
        "revision": NEW,
        "engine_sha": NEW,
    }


def test_post_ci_without_new_image_uses_actual_published_engine(release):
    api = api_fixture(
        runs=[run_record(NEW), run_record(OLD)],
        unpublished=(NEW,),
        differences={
            f"/compare/{OLD}...{NEW}": {
                "status": "ahead",
                "files": [{"filename": "docs/bazel.md"}],
            }
        },
    )
    assert release.plan(
        api, "workflow_run", {"workflow_run": run_record(NEW)}
    ) == {"ready": "true", "revision": NEW, "engine_sha": OLD}


@pytest.mark.parametrize(
    "filename,ready",
    [
        ("newsletter/content-config/editorial.yaml", True),
        ("newsletter/src/newsletter/content_config.py", False),
    ],
)
def test_config_change_uses_latest_tested_source_for_compatibility(
    release, filename, ready
):
    api = api_fixture(
        current=PR,
        runs=[run_record(NEW), run_record(OLD)],
        unpublished=(NEW,),
        differences={
            f"/compare/{NEW}...{PR}": {
                "status": "ahead",
                "files": [{"filename": filename}],
            },
            f"/compare/{OLD}...{PR}": {
                "status": "ahead",
                "files": [
                    {"filename": "docs/bazel.md"},
                    {"filename": filename},
                ],
            },
        },
    )
    result = release.plan(api, "workflow_dispatch", {})
    if ready:
        assert result == {"ready": "true", "revision": PR, "engine_sha": OLD}
    else:
        assert result == {
            "ready": "false",
            "reason": "candidate_engine_ci_required",
        }
    assert [
        path for _, path, *_ in api.calls if path.startswith("/compare/")
    ] == [f"/compare/{NEW}...{PR}"]


def test_other_files_of_the_monorepo_never_hold_a_configuration_back(release):
    api = api_fixture(
        differences={
            f"/compare/{OLD}...{NEW}": {
                "status": "ahead",
                "files": [
                    {"filename": "tasks/worker/src/index.ts"},
                    {"filename": "newsletter/docs/content-config.md"},
                    {"filename": "newsletter/content-config/models.yaml"},
                ],
            }
        }
    )
    assert release.plan(api, "push", {"ref": "refs/heads/main"}) == {
        "ready": "true",
        "revision": NEW,
        "engine_sha": OLD,
    }


def test_deferred_config_recovers_after_its_no_image_ci_succeeds(release):
    differences = {
        f"/compare/{OLD}...{PR}": {
            "status": "ahead",
            "files": [
                {"filename": "newsletter/src/newsletter/usage.py"},
                {"filename": "newsletter/content-config/editorial.yaml"},
            ],
        }
    }
    before_ci = api_fixture(current=PR, differences=differences)
    assert release.plan(before_ci, "workflow_dispatch", {})["ready"] == "false"
    after_ci = api_fixture(
        current=PR,
        runs=[run_record(PR), run_record(NEW), run_record(OLD)],
        unpublished=(PR, NEW),
        differences=differences,
    )
    assert release.plan(
        after_ci, "workflow_run", {"workflow_run": run_record(PR)}
    ) == {"ready": "true", "revision": PR, "engine_sha": OLD}


@pytest.mark.parametrize(
    "status", ["behind", "diverged", "identical", "unknown"]
)
def test_tested_engine_must_be_same_commit_or_ancestor_not_diverged(
    release, status
):
    api = api_fixture(
        differences={
            f"/compare/{OLD}...{NEW}": {
                "status": status,
                "files": [
                    {"filename": "newsletter/content-config/editorial.yaml"}
                ],
            }
        }
    )
    assert release.compatible_engine(api, NEW) is None


def test_same_engine_needs_no_diff_request_and_empty_tree_diff_is_safe(release):
    api = api_fixture(runs=[run_record(NEW)])
    assert release.compatible_engine(api, NEW) == NEW
    assert not any("/compare/" in path for _, path, *_ in api.calls)
    api = api_fixture(
        differences={
            f"/compare/{OLD}...{NEW}": {"status": "ahead", "files": []}
        }
    )
    assert release.compatible_engine(api, NEW) == OLD


def test_engine_lookup_does_not_trust_the_status_filtered_listing(release):
    # The status=success listing lagged by months on 2026-09-30; the unfiltered
    # listing is newest-first, so success is checked per run instead.
    api = api_fixture(
        runs=[run_record(NEW, conclusion="failure"), run_record(OLD)]
    )
    assert release.compatible_engine(api, NEW) == OLD
    paths = [path for _, path, *_ in api.calls if path.startswith("/actions/")]
    assert paths and all("status=" not in path for path in paths)


@pytest.mark.parametrize(
    "files",
    [None, "not-list", [{"filename": "newsletter/content-config/a"}] * 300],
)
def test_missing_or_truncated_compare_files_cannot_prove_compatibility(
    release, files
):
    api = api_fixture(
        differences={
            f"/compare/{OLD}...{NEW}": {"status": "ahead", "files": files}
        }
    )
    assert release.compatible_engine(api, NEW) is None


def test_oversized_compare_cannot_prove_compatibility_or_fail_the_run(
    release,
):
    # An old engine's compare grows with every unrelated monorepo commit; on
    # 2026-10-14 it passed the response cap and every content-config run after a
    # green main CI failed.
    def respond(request, timeout):
        path = request.full_url.removeprefix(api.prefix)
        if path.startswith("/compare/"):
            return io.BytesIO(b" " * (release.MAX_RESPONSE + 1))
        if path.startswith("/actions/workflows/"):
            value = {"workflow_runs": [run_record(OLD)]}
        elif path.startswith("/actions/runs/"):
            job = {"name": release.PUBLISH_JOB, "conclusion": "success"}
            value = {"jobs": [job]}
        else:
            value = {"object": {"sha": NEW}}
        return io.BytesIO(json.dumps(value).encode())

    api = release.GitHub("ziyixi/newsletter", SECRET)
    api.opener = mock.Mock()
    api.opener.open.side_effect = respond
    assert release.plan(
        api, "workflow_run", {"workflow_run": run_record(NEW)}
    ) == {"ready": "false", "reason": "candidate_engine_ci_required"}
    # Every other endpoint still fails closed.
    api.opener.open.side_effect = None
    api.opener.open.return_value = io.BytesIO(b" " * (release.MAX_RESPONSE + 1))
    with pytest.raises(release.ReleaseError):
        api.main()


@pytest.mark.parametrize(
    "bad",
    [
        run_record(OLD, conclusion="failure"),
        run_record(OLD, event="pull_request"),
        run_record(OLD, head_branch="feature"),
    ],
)
def test_only_successful_main_push_service_ci_is_eligible(release, bad):
    api = api_fixture(runs=[bad, run_record(NEW)])
    assert release.compatible_engine(api, NEW) == NEW


@pytest.mark.parametrize(
    "event_name,ref",
    [
        ("push", "refs/heads/feature"),
        ("push", "refs/tags/main"),
        ("pull_request", "refs/heads/main"),
        ("pull_request_target", "refs/heads/main"),
        ("schedule", "refs/heads/main"),
    ],
)
def test_only_main_or_manual_runs_can_plan_publication(
    release, event_name, ref
):
    # Branch CI validates candidate configuration itself.
    api = api_fixture()
    with pytest.raises(release.ReleaseError):
        release.plan(api, event_name, {"ref": ref, "after": NEW})
    api.request.assert_not_called()


@pytest.mark.parametrize(
    "run",
    [
        run_record(NEW, conclusion="failure"),
        run_record(NEW, event="pull_request"),
        run_record(NEW, head_branch="published"),
    ],
)
def test_untrusted_workflow_run_cannot_start_publication(release, run):
    api = api_fixture()
    assert (
        release.plan(api, "workflow_run", {"workflow_run": run})["ready"]
        == "false"
    )
    api.request.assert_not_called()


@pytest.fixture
def artifact(tmp_path):
    raw = json.dumps(BUNDLE).encode()
    (tmp_path / "bundle.json").write_bytes(raw)
    (tmp_path / "validation.json").write_text(
        json.dumps(
            {
                "revision": NEW,
                "engine_sha": OLD,
                "image_id": IMAGE,
                "bundle_sha256": hashlib.sha256(raw).hexdigest(),
            }
        )
    )
    return tmp_path


def publisher(
    *,
    parent: str | None = PARENT,
    mains: list | None = None,
    published: object = None,
    newer: object = "newsletter/content-config/editorial.yaml",
):
    calls = []

    def request(method, path, value=None, **kwargs):
        calls.append((method, path, value, kwargs))
        if path == "/git/ref/heads/published":
            return {"object": {"sha": parent}} if parent else None
        if path == f"/contents/bundle.json?ref={parent}" and method == "GET":
            if isinstance(published, Exception):
                raise published
            return published or encoded({"revision": OLD, "synthetic": "old"})
        if path == f"/compare/{NEW}...{PR}" and method == "GET":
            return {"status": "ahead", "files": [{"filename": newer}]}
        if path == "/git/blobs":
            return {"sha": BLOB}
        if path == "/git/trees":
            return {"sha": TREE}
        if path == "/git/commits":
            return {"sha": COMMIT}
        if path in {"/git/refs/heads/published", "/git/refs"}:
            return {}
        raise AssertionError("unexpected publication path")

    return types.SimpleNamespace(
        main=mock.Mock(side_effect=mains or [NEW, NEW]),
        request=mock.Mock(side_effect=request),
        calls=calls,
    )


def test_publisher_writes_single_bundle_tree_with_nonforce_parent_cas(
    release, artifact
):
    api = publisher()
    assert release.publish(api, NEW, artifact)
    blob = next(
        value for _, path, value, _ in api.calls if path == "/git/blobs"
    )
    assert (
        base64.b64decode(blob["content"])
        == (artifact / "bundle.json").read_bytes()
    )
    tree = next(
        value for _, path, value, _ in api.calls if path == "/git/trees"
    )
    assert tree == {
        "tree": [
            {
                "path": "bundle.json",
                "mode": "100644",
                "type": "blob",
                "sha": BLOB,
            }
        ]
    }
    commit = next(
        value for _, path, value, _ in api.calls if path == "/git/commits"
    )
    assert commit["parents"] == [PARENT]
    assert api.calls[-1] == (
        "PATCH",
        "/git/refs/heads/published",
        {"sha": COMMIT, "force": False},
        {},
    )
    assert api.main.call_count == 2
    assert all("main" not in path for _, path, *_ in api.calls)


def test_first_publication_creates_only_published_branch(release, artifact):
    api = publisher(parent=None)
    assert release.publish(api, NEW, artifact)
    assert not any(path.startswith("/contents") for _, path, *_ in api.calls)
    assert api.calls[-1] == (
        "POST",
        "/git/refs",
        {"ref": "refs/heads/published", "sha": COMMIT},
        {},
    )
    commit = next(
        value for _, path, value, _ in api.calls if path == "/git/commits"
    )
    assert commit["parents"] == []


def test_unchanged_content_is_not_published_again(release, artifact, capsys):
    # Each bundle embeds its revision and a digest over it; nothing else
    # differs, so the published branch keeps its commit.
    api = publisher(published=encoded(PREVIOUS))
    assert not release.publish(api, NEW, artifact)
    assert [path for _, path, *_ in api.calls] == [
        "/git/ref/heads/published",
        f"/contents/bundle.json?ref={PARENT}",
    ]
    assert "Skipped publication" in capsys.readouterr().out


@pytest.mark.parametrize(
    "published",
    [
        encoded({**PREVIOUS, "synthetic": "another artifact"}),
        encoded({**PREVIOUS, "editorial": {"max_deep": 1}}),
        encoded({"revision": OLD}),
        encoded([PREVIOUS]),
        {"type": "file", "encoding": "base64", "content": "%%%"},
        {"type": "file", "encoding": "none", "content": ""},
        {"type": "dir"},
    ],
)
def test_changed_or_unreadable_published_content_is_published(
    release, artifact, published
):
    api = publisher(published=published)
    assert release.publish(api, NEW, artifact)
    assert api.calls[-1][:2] == ("PATCH", "/git/refs/heads/published")


def test_unavailable_published_bundle_does_not_block_publication(
    release, artifact
):
    api = publisher(published=release.ReleaseError("GitHub request failed"))
    assert release.publish(api, NEW, artifact)
    assert api.calls[-1][:2] == ("PATCH", "/git/refs/heads/published")


@pytest.mark.parametrize("mains", [[PR], [NEW, PR]])
@pytest.mark.parametrize(
    "newer", ["newsletter/content-config/editorial.yaml", None]
)
def test_a_newer_or_unknown_configuration_on_main_is_never_overwritten(
    release, artifact, mains, newer
):
    api = publisher(mains=mains, newer=newer)
    assert not release.publish(api, NEW, artifact)
    assert not any(path.startswith("/git/refs") for _, path, *_ in api.calls)


def test_a_commit_to_other_files_does_not_delay_the_configuration(
    release, artifact
):
    api = publisher(mains=[PR, PR], newer="tasks/worker/src/index.ts")
    assert release.publish(api, NEW, artifact)
    assert api.calls[-1][:2] == ("PATCH", "/git/refs/heads/published")


@pytest.mark.parametrize(
    "field,value",
    [
        ("revision", OLD),
        ("engine_sha", "main"),
        ("image_id", "service:latest"),
        ("bundle_sha256", "incorrect"),
    ],
)
def test_tampered_receipt_cannot_publish(release, artifact, field, value):
    receipt = json.loads((artifact / "validation.json").read_bytes())
    receipt[field] = value
    (artifact / "validation.json").write_text(json.dumps(receipt))
    api = publisher()
    with pytest.raises(release.ReleaseError):
        release.publish(api, NEW, artifact)
    api.main.assert_not_called()
    api.request.assert_not_called()


def test_ambiguous_ref_update_is_not_blindly_retried(release, artifact):
    api = publisher()
    original = api.request.side_effect

    def fail_once(method, path, value=None, **kwargs):
        if method == "PATCH":
            raise release.ReleaseError("ambiguous network outcome")
        return original(method, path, value, **kwargs)

    api.request.side_effect = fail_once
    with pytest.raises(release.ReleaseError):
        release.publish(api, NEW, artifact)
    assert (
        sum(call.args[0] == "PATCH" for call in api.request.call_args_list) == 1
    )


def test_validation_uses_exact_image_id_host_owned_output_and_no_network(
    release, tmp_path, monkeypatch
):
    source = tmp_path / "source"
    source.mkdir()
    output = tmp_path / "output"
    calls = []

    def run(arguments, **options):
        calls.append((arguments, options))
        if arguments[1:3] == ["image", "inspect"]:
            return types.SimpleNamespace(
                stdout=json.dumps(
                    {"id": IMAGE, "os": "linux", "architecture": "amd64"}
                )
            )
        if arguments[1] == "run" and "build" in arguments:
            (output / "bundle.json").write_text(json.dumps({"revision": NEW}))
        return types.SimpleNamespace(stdout="")

    monkeypatch.setattr(release.subprocess, "run", run)
    monkeypatch.setenv("GITHUB_REPOSITORY", "ziyixi/todofy")
    tag = "ghcr.io/ziyixi/todofy-newsletter:service-" + OLD
    release.validate(tag, OLD, NEW, source, output, pull=True)
    containers = [arguments for arguments, _ in calls if arguments[1] == "run"]
    assert len(containers) == 2
    assert calls[0][0] == [
        "docker",
        "pull",
        "--platform",
        "linux/amd64",
        "--",
        tag,
    ]
    for arguments in containers:
        for option, value in (
            ("--network", "none"),
            ("--pull", "never"),
            ("--user", f"{os.getuid()}:{os.getgid()}"),
            ("--platform", "linux/amd64"),
            ("--memory", "256m"),
        ):
            assert arguments[arguments.index(option) + 1] == value
        assert IMAGE in arguments and tag not in arguments
        assert "--read-only" in arguments
        assert not {"--env", "--env-file", "-e", "--privileged"} & set(
            arguments
        )
        assert all("docker.sock" not in item for item in arguments)
    assert f"type=bind,src={source},dst=/config,readonly" in containers[0]
    assert f"type=bind,src={output},dst=/out,readonly" in containers[1]
    receipt = json.loads((output / "validation.json").read_bytes())
    assert receipt["image_id"] == IMAGE and receipt["engine_sha"] == OLD
    assert (
        receipt["bundle_sha256"]
        == hashlib.sha256((output / "bundle.json").read_bytes()).hexdigest()
    )
    assert (
        len([arguments for arguments, _ in calls if arguments[1] == "rm"]) == 2
    )


@pytest.mark.parametrize(
    "architecture,image_id", [("arm64", IMAGE), ("amd64", "mutable:tag")]
)
def test_wrong_architecture_or_mutable_image_stops_before_container(
    release, tmp_path, monkeypatch, architecture, image_id
):
    source = tmp_path / "source"
    source.mkdir()
    calls = []

    def run(arguments, **kwargs):
        calls.append(arguments)
        return types.SimpleNamespace(
            stdout=json.dumps(
                {"id": image_id, "os": "linux", "architecture": architecture}
            )
        )

    monkeypatch.setattr(release.subprocess, "run", run)
    with pytest.raises(release.ReleaseError):
        release.validate(
            "local-test", OLD, NEW, source, tmp_path / "out", pull=False
        )
    assert len(calls) == 1


def test_a_configuration_the_running_engine_refuses_waits_for_its_release(
    release, tmp_path, monkeypatch, capsys
):
    """The tested image reads the bundle; the server's older one decides."""
    source = tmp_path / "source"
    source.mkdir()
    decisions = tmp_path / "decisions"
    monkeypatch.setenv("GITHUB_OUTPUT", str(decisions))
    running = "sha256:" + "5" * 64
    reference = f"ghcr.io/ziyixi/todofy-newsletter@{running}"
    older = "sha256:" + "6" * 64

    def attempt(name, *, stderr="", returncode=1, digest=running):
        calls = []

        def run(arguments, **options):
            calls.append(arguments)
            if arguments[1:3] == ["image", "inspect"]:
                image = older if arguments[-1] == reference else IMAGE
                return types.SimpleNamespace(
                    stdout=json.dumps(
                        {"id": image, "os": "linux", "architecture": "amd64"}
                    )
                )
            if "build" in arguments:
                bundle = tmp_path / name / "bundle.json"
                bundle.write_text(json.dumps({"revision": NEW}))
            if older in arguments and stderr:
                raise subprocess.CalledProcessError(
                    returncode, arguments, stderr=stderr
                )
            return types.SimpleNamespace(stdout="")

        monkeypatch.setattr(release.subprocess, "run", run)
        monkeypatch.setattr(
            release.sys,
            "argv",
            [
                "publish_content_config.py",
                "validate",
                f"--image=ghcr.io/ziyixi/todofy-newsletter:service-{OLD}",
                f"--engine-sha={OLD}",
                f"--revision={NEW}",
                f"--source={source}",
                f"--output={tmp_path / name}",
                f"--running={digest}",
                "--pull",
            ],
        )
        decisions.write_text("")
        return release.main(), decisions.read_text(), calls

    code, decided, calls = attempt("accepted")
    assert (code, decided) == (0, "validated=true\n")
    assert [item[-1] for item in calls if item[1] == "pull"][-1] == reference
    last = [item for item in calls if item[1] == "run"][-1]
    assert older in last and last[-3:] == [
        "validate",
        "--bundle",
        "/out/bundle.json",
    ]
    code, decided, _ = attempt("refused", stderr="CONTENT_CONFIG_INVALID\n")
    assert (code, decided) == (0, "validated=false\n")
    assert "::notice::" in capsys.readouterr().out
    # A container that fails for any other reason proves nothing.
    for number, failure in enumerate(
        (
            {"stderr": SECRET},
            {"stderr": "CONTENT_CONFIG_INVALID", "returncode": 125},
        )
    ):
        code, decided, _ = attempt(f"failed-{number}", **failure)
        assert (code, decided) == (1, "")
    # A new account has no server yet.
    code, decided, calls = attempt("first", digest="")
    assert (code, decided) == (0, "validated=true\n")
    assert not any(reference in item for item in calls)
    assert attempt("mutable", digest="latest")[:2] == (1, "")
    assert SECRET not in "".join(capsys.readouterr())


@pytest.mark.parametrize(
    "ledger,expected",
    [
        ({"units": {"newsletter": {"images": {"newsletter": IMAGE}}}}, IMAGE),
        ({"units": {"newsletter": {"images": {}}}}, ""),
        ({"units": {}}, ""),
        (None, ""),
    ],
)
def test_the_running_image_comes_from_the_release_ledger(
    release, ledger, expected
):
    request = mock.Mock(return_value=ledger and encoded(ledger))
    api = types.SimpleNamespace(request=request)
    assert release.running_image(api) == expected
    request.assert_called_once_with(
        "GET", "/contents/releases.json?ref=deploy-state", missing=True
    )


@pytest.mark.parametrize(
    "ledger",
    [
        [],
        {"units": {"newsletter": "synthetic"}},
        {"units": {"newsletter": {"images": {"newsletter": "service:latest"}}}},
    ],
)
def test_a_ledger_that_names_no_digest_stops_the_publication(release, ledger):
    api = types.SimpleNamespace(request=mock.Mock(return_value=encoded(ledger)))
    with pytest.raises(release.ReleaseError):
        release.running_image(api)


def test_validation_timeout_cleans_only_its_unique_container(
    release, monkeypatch
):
    calls = []

    def run(arguments, **kwargs):
        calls.append((arguments, kwargs))
        if arguments[1] == "run":
            raise subprocess.TimeoutExpired(SECRET, 180)
        return types.SimpleNamespace(stdout="")

    monkeypatch.setattr(release.subprocess, "run", run)
    with pytest.raises(release.ReleaseError) as caught:
        release.run_container(
            release.docker_base(IMAGE) + [IMAGE, "-m", "newsletter.config_cli"]
        )
    name = calls[0][0][calls[0][0].index("--name") + 1]
    assert name.startswith("newsletter-content-validation-")
    assert calls[-1][0] == ["docker", "rm", "--force", name]
    assert calls[-1][1]["timeout"] == 15
    assert SECRET not in str(caught.value)


def test_api_credentials_have_fixed_origin_no_redirect_or_environment_proxy(
    release, monkeypatch
):
    handlers = []
    opener = mock.Mock()
    opener.open.return_value = io.BytesIO(b'{"synthetic":true}')

    def build(*values):
        handlers.extend(values)
        return opener

    monkeypatch.setattr(release.urllib_request, "build_opener", build)
    api = release.GitHub("ziyixi/newsletter", SECRET)
    assert api.request("GET", "/git/ref/heads/main") == {"synthetic": True}
    request = opener.open.call_args.args[0]
    assert (
        request.full_url
        == "https://api.github.com/repos/ziyixi/newsletter/git/ref/heads/main"
    )
    assert request.get_header("Authorization") == "Bearer " + SECRET
    assert opener.open.call_args.kwargs["timeout"] == 30
    assert any(isinstance(handler, release.NoRedirect) for handler in handlers)
    assert any(
        isinstance(handler, release.urllib_request.ProxyHandler)
        and handler.proxies == {}
        for handler in handlers
    )
    assert (
        release.NoRedirect().redirect_request(
            None, None, 302, "", {}, "https://evil.invalid"
        )
        is None
    )


@pytest.mark.parametrize(
    "error",
    [
        urllib_error.HTTPError("https://example.org", 403, SECRET, {}, None),
        urllib_error.HTTPError(
            "https://example.org",
            302,
            SECRET,
            {"Location": "https://evil.invalid"},
            None,
        ),
        urllib_error.URLError(SECRET),
        TimeoutError(SECRET),
        ConnectionResetError(SECRET),
        http_client.BadStatusLine(SECRET),
    ],
)
def test_api_failures_never_echo_credentials_or_remote_text(release, error):
    api = release.GitHub("ziyixi/newsletter", SECRET)
    api.opener = mock.Mock()
    api.opener.open.side_effect = error
    api.sleep = mock.Mock()
    with pytest.raises(release.ReleaseError) as caught:
        api.request("GET", "/git/ref/heads/main")
    assert SECRET not in str(caught.value)


def http_error(code: int) -> urllib_error.HTTPError:
    return urllib_error.HTTPError("https://example.org", code, SECRET, {}, None)


def flaky_api(release, *outcomes):
    """A client whose opener answers each outcome in turn and never sleeps."""
    api = release.GitHub("ziyixi/newsletter", SECRET)
    api.opener = mock.Mock()
    api.opener.open.side_effect = list(outcomes)
    sleeps = []
    api.sleep = sleeps.append
    return api, sleeps


def test_api_reads_retry_transient_gateway_and_connection_failures(release):
    # A heavy CI run's job listing answers 502 or 504 now and then; a read is
    # safe to repeat after a short, bounded wait.
    api, sleeps = flaky_api(
        release,
        http_error(502),
        http_error(504),
        io.BytesIO(b'{"synthetic":true}'),
    )
    assert api.request("GET", "/actions/runs/1/jobs") == {"synthetic": True}
    assert api.opener.open.call_count == 3
    assert sleeps == [2, 5]

    api, sleeps = flaky_api(
        release,
        ConnectionResetError(SECRET),
        urllib_error.URLError(SECRET),
        io.BytesIO(b'{"synthetic":true}'),
    )
    assert api.request("GET", "/git/ref/heads/main") == {"synthetic": True}
    assert api.opener.open.call_count == 3
    assert sleeps == [2, 5]


def test_api_read_retries_are_bounded_and_never_echo_remote_text(release):
    api, sleeps = flaky_api(release, *(http_error(502) for _ in range(6)))
    with pytest.raises(release.ReleaseError) as caught:
        api.request("GET", "/actions/runs/1/jobs")
    assert api.opener.open.call_count == 5
    assert sleeps == [2, 5, 15, 30]
    assert str(caught.value) == "GitHub release request failed (HTTP 502)"
    assert SECRET not in str(caught.value)


def test_api_reads_retry_a_connection_lost_mid_response(release):
    api, sleeps = flaky_api(
        release,
        http_client.IncompleteRead(b""),
        http_client.BadStatusLine(SECRET),
        io.BytesIO(b'{"synthetic":true}'),
    )
    assert api.request("GET", "/actions/runs/1/jobs") == {"synthetic": True}
    assert sleeps == [2, 5]

    api, sleeps = flaky_api(
        release, *(http_client.IncompleteRead(b"") for _ in range(5))
    )
    with pytest.raises(release.ReleaseError) as caught:
        api.request("GET", "/actions/runs/1/jobs")
    assert str(caught.value) == "GitHub release request failed"


def test_api_reads_outlast_a_longer_gateway_outage(release):
    # Three attempts within seven seconds still failed one run in sixty.
    api, sleeps = flaky_api(
        release,
        *(http_error(502) for _ in range(4)),
        io.BytesIO(b'{"synthetic":true}'),
    )
    assert api.request("GET", "/actions/runs/1/jobs") == {"synthetic": True}
    assert sleeps == [2, 5, 15, 30]


@pytest.mark.parametrize(
    ("failure", "shown"),
    [
        (
            lambda release: release.ReleaseError(
                "GitHub release request failed (HTTP 502)"
            ),
            "Configuration release failed (GitHub release request failed "
            "(HTTP 502)); inspect the configuration and CI engine status.",
        ),
        (
            lambda release: KeyError(SECRET),
            "Configuration release failed; "
            "inspect the configuration and CI engine status.",
        ),
        (
            lambda release: ValueError(SECRET),
            "Configuration release failed; "
            "inspect the configuration and CI engine status.",
        ),
    ],
    ids=["release-error", "key-error", "value-error"],
)
def test_main_prints_only_fixed_failure_reasons(
    release, monkeypatch, capsys, tmp_path, failure, shown
):
    event = tmp_path / "event.json"
    event.write_text("{}")
    monkeypatch.setenv("GITHUB_REPOSITORY", "ziyixi/todofy")
    monkeypatch.setenv("GITHUB_TOKEN", SECRET)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_run")
    monkeypatch.setenv("GITHUB_EVENT_PATH", str(event))
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    monkeypatch.setattr(
        release.sys, "argv", ["publish_content_config.py", "plan"]
    )

    def plan(*_args):
        raise failure(release)

    monkeypatch.setattr(release, "plan", plan)
    assert release.main() == 1
    captured = capsys.readouterr()
    assert captured.err.strip() == shown
    assert SECRET not in captured.err + captured.out


@pytest.mark.parametrize("code", [401, 403, 404, 422])
def test_api_reads_do_not_retry_definite_refusals(release, code):
    api, sleeps = flaky_api(release, http_error(code), io.BytesIO(b"{}"))
    with pytest.raises(release.ReleaseError) as caught:
        api.request("GET", "/git/ref/heads/main")
    assert api.opener.open.call_count == 1
    assert sleeps == []
    assert str(caught.value) == f"GitHub release request failed (HTTP {code})"


def test_api_allowed_missing_ref_is_an_answer_not_a_retry(release):
    api, sleeps = flaky_api(release, http_error(404), io.BytesIO(b"{}"))
    assert api.request("GET", "/git/ref/heads/published", missing=True) is None
    assert api.opener.open.call_count == 1
    assert sleeps == []


def test_api_retries_transient_404_on_actions_run_jobs(release):
    jobs_path = "/actions/runs/42/jobs?filter=latest&per_page=50&page=1"
    api, sleeps = flaky_api(
        release, http_error(404), http_error(404), io.BytesIO(b'{"jobs": []}')
    )
    assert api.request("GET", jobs_path) == {"jobs": []}
    assert api.opener.open.call_count == 3
    assert sleeps == list(release.RETRY_DELAYS[:2])

    api, sleeps = flaky_api(
        release, *[http_error(404)] * (len(release.RETRY_DELAYS) + 1)
    )
    with pytest.raises(release.ReleaseError) as caught:
        api.request("GET", jobs_path)
    assert str(caught.value) == "GitHub release request failed (HTTP 404)"
    assert api.opener.open.call_count == len(release.RETRY_DELAYS) + 1
    assert sleeps == list(release.RETRY_DELAYS)

    api, sleeps = flaky_api(release, http_error(403), io.BytesIO(b"{}"))
    with pytest.raises(release.ReleaseError) as caught:
        api.request("GET", jobs_path)
    assert str(caught.value) == "GitHub release request failed (HTTP 403)"
    assert api.opener.open.call_count == 1
    assert sleeps == []


@pytest.mark.parametrize("method", ["POST", "PATCH"])
@pytest.mark.parametrize(
    "failure",
    [
        lambda: http_error(502),
        lambda: urllib_error.URLError(SECRET),
        lambda: TimeoutError(SECRET),
        lambda: ConnectionResetError(SECRET),
        lambda: http_client.IncompleteRead(b""),
    ],
    ids=[
        "http-502",
        "url-error",
        "timeout",
        "connection-reset",
        "incomplete-read",
    ],
)
def test_api_writes_are_single_attempts(release, method, failure):
    # The write may have landed before the failure, so repeating it is the
    # caller's decision (see the ambiguous ref update test above).
    api, sleeps = flaky_api(release, failure(), io.BytesIO(b"{}"))
    with pytest.raises(release.ReleaseError) as caught:
        api.request(method, "/git/refs/heads/published", {"sha": COMMIT})
    assert api.opener.open.call_count == 1
    assert sleeps == []
    assert SECRET not in str(caught.value)


def test_a_skipped_follow_up_cannot_evict_a_queued_publication():
    config = load_workflow("content-config.yml")
    group = " ".join(config["concurrency"]["group"].split())
    assert "github.event_name == 'workflow_run'" in group
    assert "github.event.workflow_run.event != 'push'" in group
    assert "github.event.workflow_run.head_branch != 'main'" in group
    assert "github.event.workflow_run.conclusion != 'success'" in group
    assert (
        "format('newsletter-content-config-idle-{0}', github.run_id)" in group
    )
    assert "|| 'newsletter-content-config-publish'" in group
    assert config["concurrency"]["cancel-in-progress"] == "false"


def test_publication_trusts_main_and_gives_each_job_its_own_permissions():
    config = load_workflow("content-config.yml")
    assert config["permissions"] == {"contents": "read"}
    assert {
        name: job["permissions"] for name, job in config["jobs"].items()
    } == {
        "validate": {"contents": "read", "actions": "read"},
        "publish": {"contents": "write"},
    }
    # Branch CI checked the configuration before it reached main, so only a
    # main commit that changes it, a successful main CI (after an engine
    # change) or a dispatched run (Deploy state's, after a release) reaches
    # publication.
    assert set(config["on"]) == {"push", "workflow_run", "workflow_dispatch"}
    assert config["on"]["push"]["branches"] == ["main"]
    assert config["on"]["workflow_run"]["branches"] == ["main"]
    assert (
        "github.event.workflow_run.conclusion == 'success'"
        in config["jobs"]["validate"]["if"]
    )
    # The engine image runs the untrusted configuration without a credential.
    validate = next(
        step
        for step in config["jobs"]["validate"]["steps"]
        if step.get("id") == "validate"
    )
    assert set(validate["env"]) == {"ENGINE_SHA", "REVISION", "RUNNING"}
    assert "secrets." not in json.dumps(config)


def test_every_published_image_passed_the_gate_on_main(release):
    # compatible_engine finds a published image by this job's name and takes
    # it as tested. No other test reads the conditions that make it so.
    jobs = load_workflow("ci.yml")["jobs"]
    assert jobs["newsletter-image"]["name"] == release.PUBLISH_JOB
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


@pytest.mark.parametrize(
    "conclusion", ["skipped", "failure", "cancelled", None]
)
def test_green_run_without_actual_image_publication_is_ineligible(
    release, conclusion
):
    api = api_fixture(runs=[run_record(NEW)])
    original = api.request.side_effect

    def request(method, path, value=None, **kwargs):
        if path.startswith("/actions/runs/"):
            return {
                "jobs": [
                    {
                        "name": "newsletter image",
                        "conclusion": conclusion,
                    }
                ]
            }
        return original(method, path, value, **kwargs)

    api.request.side_effect = request
    assert release.compatible_engine(api, NEW) is None


def test_image_job_listing_is_paginated_and_requires_exact_job(release):
    api = api_fixture(runs=[run_record(NEW)])
    original = api.request.side_effect

    def request(method, path, value=None, **kwargs):
        if path.startswith("/actions/runs/"):
            if path.endswith("&page=1"):
                return {
                    "jobs": [{"name": "unrelated", "conclusion": "success"}]
                    * 50
                }
            return {
                "jobs": [
                    {
                        "name": "newsletter image",
                        "conclusion": "success",
                    }
                ]
            }
        return original(method, path, value, **kwargs)

    api.request.side_effect = request
    assert release.compatible_engine(api, NEW) == NEW
    identity = run_record(NEW)["id"]
    assert job_listings(api) == [
        f"/actions/runs/{identity}/jobs?filter=latest&per_page=50&page={page}"
        for page in (1, 2)
    ]


def job_listings(api) -> list[str]:
    return [
        call.args[1]
        for call in api.request.call_args_list
        if "/jobs?" in call.args[1]
    ]


@pytest.mark.parametrize("count,pages", [(49, 1), (50, 6)])
def test_image_job_listing_ends_at_a_short_page_or_the_job_bound(
    release, count, pages
):
    # Six pages of 50 keep the 300-job bound of three pages of 100.
    api = api_fixture(runs=[run_record(NEW)])
    original = api.request.side_effect

    def request(method, path, value=None, **kwargs):
        if path.startswith("/actions/runs/"):
            return {"jobs": [{"name": "unrelated"}] * count}
        return original(method, path, value, **kwargs)

    api.request.side_effect = request
    assert release.compatible_engine(api, NEW) is None
    assert len(job_listings(api)) == pages
    assert job_listings(api)[-1].endswith(f"&per_page=50&page={pages}")


def test_direct_engine_comparison_and_already_published_helpers(release):
    api = api_fixture()
    assert release.engine_unchanged(api, NEW, NEW) is True
    assert release.engine_unchanged(api, OLD, NEW) is True

    def raise_oversize(*args, **kwargs):
        raise release.ResponseTooLargeError("too large")

    api.request.side_effect = raise_oversize
    assert release.engine_unchanged(api, OLD, NEW) is False

    pub_api = publisher(published=encoded(PREVIOUS))
    assert (
        release.already_published(pub_api, PARENT, json.dumps(BUNDLE).encode())
        is True
    )
    assert (
        release.already_published(
            pub_api,
            PARENT,
            json.dumps({**BUNDLE, "synthetic": "changed"}).encode(),
        )
        is False
    )
