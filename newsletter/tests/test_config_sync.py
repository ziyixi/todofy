"""Bundle validation with in-process GitHub transport and no live providers."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
import contextlib
import errno
import json
import pathlib
import sqlite3
import subprocess
import unittest.mock as mock

import httpx
import pytest

import newsletter.config_sync as config_sync
import newsletter.content_config as content_config
import tests.support.content as sample

SHA = "a" * 40
FIRST = "b" * 40
SECRET = "synthetic-github-read-token-not-a-live-credential"


def bundle(revision: str = SHA) -> dict:
    return sample.snapshot(revision)


@pytest.fixture
def seeded(tmp_path: pathlib.Path) -> config_sync.ConfigSync:
    """A volume whose first install took the published release FIRST."""
    sync = config_sync.ConfigSync(
        config_sync.SyncSettings(tmp_path),
        source_for(bundle(FIRST), commit=FIRST),
    )
    sync.initialize()
    return sync


def source_for(
    value: dict, requests: list | None = None, *, commit: str = SHA
) -> config_sync.GitHubSource:
    def handle(request: httpx.Request) -> httpx.Response:
        if requests is not None:
            requests.append(request)
        assert "authorization" not in request.headers
        if request.url.path.endswith("/git/ref/heads/published"):
            return httpx.Response(
                200, json={"object": {"type": "commit", "sha": commit}}
            )
        assert request.url.path.endswith("/contents/bundle.json")
        assert request.url.params["ref"] == commit
        assert request.headers["accept"] == "application/vnd.github.raw+json"
        return httpx.Response(200, json=value)

    return config_sync.GitHubSource(
        "ziyixi/newsletter", httpx.MockTransport(handle)
    )


def test_pull_resolves_one_commit_then_fetches_entire_validated_bundle(
    seeded: config_sync.ConfigSync,
):
    requests: list[httpx.Request] = []
    expected = bundle()
    seeded.source = source_for(expected, requests)
    report = seeded.once()
    assert report["error"] is None
    assert report["wanted_commit"] == SHA
    assert report["active_revision"] == SHA
    assert report["active_digest"] == expected["digest"]
    assert content_config.load_active(seeded.root) == expected
    assert len(requests) == 2
    assert all(request.url.host == "api.github.com" for request in requests)
    assert SECRET not in json.dumps(report)


def test_identical_digest_does_not_reinstall(
    seeded: config_sync.ConfigSync, monkeypatch
):
    seeded.source = source_for(bundle())
    seeded.once()
    install = mock.Mock(
        side_effect=AssertionError("must not rewrite an identical release")
    )
    monkeypatch.setattr(content_config, "install_snapshot", install)
    assert seeded.once()["error"] is None
    install.assert_not_called()


def test_an_active_commit_is_not_downloaded_again(
    seeded: config_sync.ConfigSync,
):
    requests: list[httpx.Request] = []
    seeded.source = source_for(bundle(), requests)
    seeded.once()
    requests.clear()
    report = seeded.once()
    assert report["error"] is None
    assert report["active_revision"] == SHA
    assert [request.url.path.rsplit("/", 1)[1] for request in requests] == [
        "published"
    ]
    # Another active release (a pin that was lifted) is replaced again.
    content_config.install_snapshot(seeded.root, bundle(FIRST))
    requests.clear()
    assert seeded.once()["active_revision"] == SHA
    assert len(requests) == 2


@pytest.mark.parametrize(
    "status,code",
    [
        (401, "CONFIG_GITHUB_ACCESS_OR_RATE_LIMIT"),
        (403, "CONFIG_GITHUB_ACCESS_OR_RATE_LIMIT"),
        (404, "CONFIG_GITHUB_REPOSITORY_OR_RELEASE_UNAVAILABLE"),
        (429, "CONFIG_GITHUB_UNAVAILABLE"),
        (500, "CONFIG_GITHUB_UNAVAILABLE"),
        (302, "CONFIG_GITHUB_UNAVAILABLE"),
    ],
)
def test_remote_errors_preserve_active_and_never_echo_response(
    seeded: config_sync.ConfigSync, status, code
):
    previous = content_config.load_active(seeded.root)
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(
            status,
            text=SECRET,
            headers={"Location": "https://evil.invalid/token"},
        )

    seeded.source = config_sync.GitHubSource(
        "ziyixi/newsletter", httpx.MockTransport(handle)
    )
    report = seeded.once()
    assert report["error"] == code
    assert content_config.load_active(seeded.root) == previous
    assert SECRET not in json.dumps(report)
    assert len(calls) == 1
    assert seeded.health()


def test_transport_failure_preserves_baseline(seeded: config_sync.ConfigSync):
    def handle(request):
        raise httpx.ConnectError(SECRET, request=request)

    seeded.source = config_sync.GitHubSource(
        "ziyixi/newsletter", httpx.MockTransport(handle)
    )
    assert seeded.once()["error"] == "CONFIG_GITHUB_NETWORK_ERROR"
    assert content_config.load_active(seeded.root)["revision"] == FIRST


def test_the_download_deadline_includes_response_headers(
    seeded: config_sync.ConfigSync, monkeypatch
):
    async def late_headers(request: httpx.Request) -> httpx.Response:
        # Move just this event loop beyond the full download budget before
        # the first response byte arrives, without waiting in real time.
        loop = asyncio.get_running_loop()
        clock = loop.time
        monkeypatch.setattr(loop, "time", lambda: clock() + 165)
        await asyncio.sleep(0.001)
        return httpx.Response(200, content=b"")

    seeded.source = config_sync.GitHubSource(
        "ziyixi/newsletter", httpx.MockTransport(late_headers)
    )
    assert seeded.once()["error"] == "CONFIG_GITHUB_NETWORK_ERROR"
    assert content_config.load_active(seeded.root)["revision"] == FIRST


def test_a_download_that_drips_ends(
    seeded: config_sync.ConfigSync, monkeypatch
):
    pieces: list[bytes] = []

    async def drip() -> AsyncIterator[bytes]:
        loop = asyncio.get_running_loop()
        clock = loop.time
        monkeypatch.setattr(loop, "time", lambda: clock() + len(pieces) * 50)
        while len(pieces) < 100:
            pieces.append(b" ")
            yield pieces[-1]
            await asyncio.sleep(0.001)

    seeded.source = config_sync.GitHubSource(
        "ziyixi/newsletter",
        httpx.MockTransport(lambda _: httpx.Response(200, content=drip())),
    )
    assert seeded.once()["error"] == "CONFIG_GITHUB_NETWORK_ERROR"
    assert len(pieces) == 3
    assert content_config.load_active(seeded.root)["revision"] == FIRST


@pytest.mark.parametrize(
    "field,value",
    [
        ("schema_version", 999),
        ("digest", "0" * 64),
        ("revision", "../untrusted"),
    ],
)
def test_invalid_bundle_never_activates(
    seeded: config_sync.ConfigSync, field, value
):
    snapshot = bundle()
    snapshot[field] = value
    seeded.source = source_for(snapshot)
    report = seeded.once()
    assert report["error"] == "CONFIG_BUNDLE_INVALID"
    assert report["wanted_commit"] == SHA
    assert report["last_success"] < report["last_attempt"]
    assert content_config.load_active(seeded.root)["revision"] == FIRST


@pytest.mark.parametrize(
    "payload",
    [
        [],
        None,
        {"object": None},
        {"object": {"sha": "main", "type": "commit"}},
        {"object": {"sha": SHA, "type": "tag"}},
    ],
)
def test_untrusted_ref_must_resolve_to_exact_commit(payload):
    source = config_sync.GitHubSource(
        "ziyixi/newsletter",
        httpx.MockTransport(lambda _: httpx.Response(200, json=payload)),
    )
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_PUBLISHED_REF_INVALID"
    ):
        source.resolve()


def test_oversized_download_rejected_before_parsing(
    seeded: config_sync.ConfigSync, monkeypatch
):
    seeded.source = source_for(bundle())
    monkeypatch.setattr(config_sync, "MAX_BUNDLE_BYTES", 50)
    # _get's default is bound at definition time; exercise the explicit limit.
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_DOWNLOAD_TOO_LARGE"
    ):
        seeded.source._get(
            "contents/bundle.json?ref=" + SHA, raw=True, limit=50
        )


@pytest.mark.parametrize(
    "raw",
    [
        '{"object":{"sha":"' + SHA + '","type":"commit","type":"commit"}}',
        "[" * 2000 + "]" * 2000,
    ],
)
def test_ambiguous_or_deep_json_is_a_safe_failure(raw):
    source = config_sync.GitHubSource(
        "ziyixi/newsletter",
        httpx.MockTransport(lambda _: httpx.Response(200, text=raw)),
    )
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_PUBLISHED_REF_INVALID"
    ):
        source.resolve()
    with pytest.raises(config_sync.SyncError, match="CONFIG_BUNDLE_INVALID"):
        source.fetch(SHA)


def test_duplicate_bundle_fields_cannot_bypass_validation():
    value = json.dumps(bundle())
    ambiguous = value[:-1] + ',"schema_version":1}'
    source = config_sync.GitHubSource(
        "ziyixi/newsletter",
        httpx.MockTransport(lambda _: httpx.Response(200, text=ambiguous)),
    )
    with pytest.raises(config_sync.SyncError, match="CONFIG_BUNDLE_INVALID"):
        source.fetch(SHA)


def test_pin_rolls_back_and_survives_restart_without_any_github_request(
    seeded: config_sync.ConfigSync,
):
    old_digest = content_config.load_active(seeded.root)["digest"]
    seeded.source = source_for(bundle())
    seeded.once()
    assert seeded.pin(old_digest)["active_revision"] == FIRST
    restarted = config_sync.ConfigSync(
        config_sync.SyncSettings(seeded.root),
        mock.Mock(side_effect=AssertionError("no network")),
    )
    report = restarted.once()
    assert report["pinned_digest"] == old_digest
    assert report["active_digest"] == old_digest
    assert report["error"] is None


def test_unpin_keeps_current_release_until_next_valid_pull(
    seeded: config_sync.ConfigSync,
):
    old_digest = content_config.load_active(seeded.root)["digest"]
    seeded.pin()
    seeded.source = source_for(bundle())
    report = seeded.unpin()
    assert report["pinned_digest"] is None
    assert report["active_digest"] == old_digest
    assert seeded.once()["active_revision"] == SHA


def test_crash_after_pin_intent_is_completed_locally(
    seeded: config_sync.ConfigSync,
):
    old_digest = content_config.load_active(seeded.root)["digest"]
    seeded.source = source_for(bundle())
    seeded.once()
    config_sync._atomic_json(seeded.root / "pin.json", {"digest": old_digest})
    seeded.source = mock.Mock()
    assert seeded.once()["active_digest"] == old_digest
    seeded.source.resolve.assert_not_called()


@pytest.mark.parametrize("digest", ["../bundle", "a" * 40, "f" * 64])
def test_pin_requires_existing_validated_local_release(
    seeded: config_sync.ConfigSync, digest
):
    old = content_config.load_active(seeded.root)
    with pytest.raises(config_sync.SyncError):
        seeded.pin(digest)
    assert content_config.load_active(seeded.root) == old
    assert not (seeded.root / "pin.json").exists()


def test_missing_baseline_is_never_polled_into_place(tmp_path: pathlib.Path):
    sync = config_sync.ConfigSync(
        config_sync.SyncSettings(tmp_path), mock.Mock()
    )
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_BASELINE_MISSING_OR_INVALID"
    ):
        sync.once()
    sync.source.resolve.assert_not_called()
    assert not (tmp_path / "active.json").exists()


def test_initialize_installs_the_published_release_in_an_empty_volume(
    tmp_path: pathlib.Path, monkeypatch
):
    denied = mock.Mock(side_effect=AssertionError("no service operations"))
    monkeypatch.setattr(sqlite3, "connect", denied)
    monkeypatch.setattr(subprocess, "Popen", denied)
    requests: list[httpx.Request] = []
    sync = config_sync.ConfigSync(
        config_sync.SyncSettings(tmp_path), source_for(bundle(), requests)
    )
    report = sync.initialize()
    assert report["active_revision"] == report["wanted_commit"] == SHA
    assert report["error"] is None and report["last_success"]
    assert content_config.load_active(tmp_path) == bundle()
    assert len(requests) == 2
    # The first poll then finds nothing new with one small request.
    requests.clear()
    assert sync.once()["error"] is None
    assert len(requests) == 1
    assert not list(tmp_path.rglob("*.sqlite3"))
    denied.assert_not_called()


@pytest.mark.parametrize(
    "answer,code",
    [
        (
            lambda request: httpx.Response(503),
            "CONFIG_GITHUB_UNAVAILABLE",
        ),
        (
            lambda request: httpx.Response(200, json={}),
            "CONFIG_PUBLISHED_REF_INVALID",
        ),
    ],
)
def test_a_failed_first_install_leaves_the_volume_empty_to_try_again(
    tmp_path: pathlib.Path, answer, code
):
    sync = config_sync.ConfigSync(
        config_sync.SyncSettings(tmp_path),
        config_sync.GitHubSource(
            "ziyixi/newsletter", httpx.MockTransport(answer)
        ),
    )
    with pytest.raises(config_sync.SyncError, match=code):
        sync.initialize()
    assert not list(tmp_path.iterdir())
    sync.source = source_for(bundle())
    assert sync.initialize()["active_revision"] == SHA


def test_initialize_validates_an_existing_snapshot_without_any_writes(
    seeded: config_sync.ConfigSync, monkeypatch
):
    pointer = seeded.root / "active.json"
    pointer.write_text(
        json.dumps(json.loads(pointer.read_text()), indent=2) + "\n"
    )
    for name in (".sync.lock", ".install.lock"):
        (seeded.root / name).unlink()
    before = {
        path.relative_to(seeded.root): (
            path.read_bytes(),
            path.stat().st_mtime_ns,
        )
        for path in seeded.root.rglob("*")
        if path.is_file()
    }
    denied = mock.Mock(side_effect=AssertionError("no initialization writes"))
    monkeypatch.setattr(config_sync, "_writer_lock", denied)
    monkeypatch.setattr(content_config, "install_snapshot", denied)
    assert seeded.initialize()["active_revision"] == FIRST
    after = {
        path.relative_to(seeded.root): (
            path.read_bytes(),
            path.stat().st_mtime_ns,
        )
        for path in seeded.root.rglob("*")
        if path.is_file()
    }
    assert after == before
    denied.assert_not_called()


@pytest.mark.parametrize(
    "filename", ["unrecognized", ".sync.lock", "active.json"]
)
def test_initialize_refuses_nonempty_missing_or_corrupt_state_without_writes(
    tmp_path: pathlib.Path, monkeypatch, filename
):
    (tmp_path / filename).write_bytes(b"synthetic preserved bytes")
    sync = config_sync.ConfigSync(config_sync.SyncSettings(tmp_path))
    denied = mock.Mock(side_effect=AssertionError("no fallback install"))
    monkeypatch.setattr(content_config, "install_snapshot", denied)
    before = {path.name: path.read_bytes() for path in tmp_path.iterdir()}
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_BASELINE_MISSING_OR_INVALID"
    ):
        sync.initialize()
    assert {
        path.name: path.read_bytes() for path in tmp_path.iterdir()
    } == before
    denied.assert_not_called()


def test_initialize_refuses_a_corrupt_existing_release_without_replacing_it(
    seeded: config_sync.ConfigSync, monkeypatch
):
    snapshot = next(seeded.root.glob("releases/*/bundle.json"))
    snapshot.write_text("{}")
    denied = mock.Mock(side_effect=AssertionError("no fallback install"))
    monkeypatch.setattr(content_config, "install_snapshot", denied)
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_BASELINE_MISSING_OR_INVALID"
    ):
        seeded.initialize()
    assert snapshot.read_bytes() == b"{}"
    denied.assert_not_called()


def test_initialize_cli_uses_the_volume_boundary(
    tmp_path: pathlib.Path, monkeypatch, capsys
):
    monkeypatch.setenv("NEWSLETTER_CONTENT_CONFIG_DIR", str(tmp_path))
    monkeypatch.setattr(config_sync.sys, "argv", ["config-sync", "initialize"])
    monkeypatch.setattr(
        config_sync.ConfigSync, "_source", lambda self: source_for(bundle())
    )
    config_sync.main()
    assert json.loads(capsys.readouterr().out)["active_revision"] == SHA


def test_initialize_rechecks_empty_state_under_the_writer_lock(
    tmp_path: pathlib.Path, monkeypatch
):
    original_lock = config_sync._writer_lock

    @contextlib.contextmanager
    def racing_writer(root):
        with original_lock(root):
            (root / "unexpected").write_bytes(b"preserve")
            yield

    monkeypatch.setattr(config_sync, "_writer_lock", racing_writer)
    denied = mock.Mock(side_effect=AssertionError("no raced install"))
    monkeypatch.setattr(content_config, "install_snapshot", denied)
    sync = config_sync.ConfigSync(
        config_sync.SyncSettings(tmp_path), source_for(bundle())
    )
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_INITIALIZATION_CONFLICT"
    ):
        sync.initialize()
    assert (tmp_path / "unexpected").read_bytes() == b"preserve"
    assert not (tmp_path / "active.json").exists()
    denied.assert_not_called()


def test_status_is_read_only_and_does_not_call_providers(
    seeded: config_sync.ConfigSync, monkeypatch
):
    before = {
        str(path): path.stat().st_mtime_ns for path in seeded.root.rglob("*")
    }
    monkeypatch.setattr(
        config_sync,
        "_writer_lock",
        mock.Mock(side_effect=AssertionError("no writes")),
    )
    seeded.source = mock.Mock()
    assert seeded.status()["active_revision"] == FIRST
    after = {
        str(path): path.stat().st_mtime_ns for path in seeded.root.rglob("*")
    }
    assert after == before
    seeded.source.resolve.assert_not_called()


def test_concurrent_writer_does_not_race_pin_or_activation(
    seeded: config_sync.ConfigSync,
):
    with config_sync._writer_lock(seeded.root):
        for operation in (seeded.once, seeded.pin, seeded.unpin):
            with pytest.raises(
                config_sync.SyncError, match="CONFIG_WRITER_BUSY"
            ):
                operation()


def test_health_requires_initialized_store_and_recent_poll(
    seeded: config_sync.ConfigSync, monkeypatch
):
    assert seeded.health()
    seeded.source = source_for(bundle())
    monkeypatch.setattr(config_sync.time, "time", lambda: 1000.0)
    seeded.once()
    assert seeded.health()
    monkeypatch.setattr(config_sync.time, "time", lambda: 2200.0)
    assert not seeded.health()


def test_anonymous_client_does_not_inherit_credentials_or_proxy_environment(
    seeded: config_sync.ConfigSync, monkeypatch
):
    monkeypatch.setenv("GITHUB_TOKEN", SECRET)
    monkeypatch.setenv("NEWSLETTER_CONFIG_GITHUB_TOKEN", SECRET)
    monkeypatch.setenv("HTTPS_PROXY", "http://untrusted.invalid:8080")
    requests = []
    seeded.source = source_for(bundle(), requests)
    assert seeded.once()["error"] is None
    assert all("authorization" not in request.headers for request in requests)


@pytest.mark.parametrize(
    "name,value,code",
    [
        (
            "NEWSLETTER_CONTENT_CONFIG_DIR",
            "relative/path",
            "CONFIG_DIRECTORY_REQUIRED",
        ),
        (
            "NEWSLETTER_CONFIG_REPOSITORY",
            "https://evil.invalid/private",
            "CONFIG_REPOSITORY_INVALID",
        ),
        ("NEWSLETTER_CONFIG_POLL_SECONDS", SECRET, "CONFIG_INTERVAL_INVALID"),
        ("NEWSLETTER_CONFIG_POLL_SECONDS", "0", "CONFIG_INTERVAL_INVALID"),
        ("NEWSLETTER_CONFIG_POLL_SECONDS", "86401", "CONFIG_INTERVAL_INVALID"),
    ],
)
def test_invalid_settings_never_echo_raw_values(
    tmp_path: pathlib.Path, monkeypatch, name, value, code
):
    monkeypatch.setenv("NEWSLETTER_CONTENT_CONFIG_DIR", str(tmp_path))
    monkeypatch.setenv(name, value)
    with pytest.raises(config_sync.SyncError, match=code) as caught:
        config_sync.SyncSettings.from_env()
    assert value not in str(caught.value)


def test_symlinked_store_and_journal_are_rejected(tmp_path: pathlib.Path):
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "link"
    link.symlink_to(real, target_is_directory=True)
    with pytest.raises(
        config_sync.SyncError, match="CONFIG_DIRECTORY_REQUIRED"
    ):
        config_sync.ConfigSync(config_sync.SyncSettings(link)).initialize()
    config_sync.ConfigSync(
        config_sync.SyncSettings(real), source_for(bundle())
    ).initialize()
    (real / ".sync.lock").unlink()
    (real / ".sync.lock").symlink_to(tmp_path / "outside")
    with pytest.raises(OSError, match=r"\.sync\.lock") as failure:
        config_sync.ConfigSync(config_sync.SyncSettings(real)).unpin()
    assert failure.value.errno == errno.ELOOP
    assert not (tmp_path / "outside").exists()


def test_cli_error_does_not_dump_arbitrary_exception(
    tmp_path: pathlib.Path, monkeypatch, capsys
):
    monkeypatch.setenv("NEWSLETTER_CONTENT_CONFIG_DIR", str(tmp_path))
    monkeypatch.setattr(config_sync.sys, "argv", ["config-sync", "initialize"])
    monkeypatch.setattr(
        config_sync.ConfigSync, "_source", lambda self: source_for(bundle())
    )
    monkeypatch.setattr(
        content_config,
        "install_snapshot",
        mock.Mock(side_effect=ValueError(SECRET)),
    )
    with pytest.raises(SystemExit) as caught:
        config_sync.main()
    assert caught.value.code == 1
    captured = capsys.readouterr()
    assert SECRET not in captured.out + captured.err
    assert "CONFIG_LOCAL_STATE_INVALID" in captured.err
