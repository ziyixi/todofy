"""What the clean-host drill runs in the image leaves settings in place."""

import importlib.util as util
import json
import os
import pathlib
import subprocess
import sys
import tomllib
import unittest.mock as mock

import newsletter.app as application
import newsletter.config_sync as config_sync
import newsletter.console_read as console_read
import newsletter.content_config as content_config
import newsletter.settings as settings
import tests.support.content as sample

ROOT = pathlib.Path(__file__).absolute().parents[2]


async def test_the_documented_mock_environment_starts_without_an_archive(
    tmp_path, monkeypatch
):
    example = json.loads(
        (ROOT / "tools/cloud-bootstrap/example.private.json").read_text()
    )
    deploy = tomllib.loads((ROOT / "newsletter/app.toml").read_text())[
        "deployment"
    ]["env"]
    env = {
        **example["vps"]["newsletter_env"],
        **deploy,
        "NEWSLETTER_DATA_DIR": str(tmp_path.resolve()),
    }
    for role in ("EDITOR", "SEND", "MONITOR"):
        env[f"NEWSLETTER_{role}_TOKEN"] = role.lower() * 12
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    config = settings.Settings.from_env()
    app = application.create_app(settings=config, start_worker=False)
    async with app.router.lifespan_context(app):
        assert app.state.notes_archive is None
        assert not console_read.ConsoleReader(config).archive_enabled


def test_the_drill_installs_a_commits_settings_and_asks_github_nothing(
    tmp_path,
):
    spec = util.spec_from_file_location(
        "newsletter_settings",
        ROOT / "tools/vps-bootstrap/drill/newsletter_settings.py",
    )
    drill = util.module_from_spec(spec)
    spec.loader.exec_module(drill)
    given = tmp_path / drill.FILE
    given.write_text(
        drill.settings(sample.SAMPLE, sample.REVISION), encoding="utf-8"
    )
    root = tmp_path / "volume"
    root.mkdir()
    environment = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join(sys.path),
        "NEWSLETTER_CONTENT_CONFIG_DIR": str(root),
    }

    # A pod that starts again runs it again, over its own result.
    for _ in range(2):
        done = subprocess.run(
            [sys.executable, "-c", drill.INSTALL, str(given)],
            env=environment,
            capture_output=True,
            text=True,
            check=False,
        )
        assert done.returncode == 0, done.stderr
        assert json.loads(done.stdout)["active_revision"] == sample.REVISION

    assert content_config.load_active(root) == sample.snapshot()
    # The pod's own two commands, with a source that must never be asked.
    source = mock.Mock(spec=config_sync.GitHubSource)
    sync = config_sync.ConfigSync(config_sync.SyncSettings(root), source)
    assert sync.initialize()["pinned_digest"] == sample.snapshot()["digest"]
    assert sync.once()["error"] is None
    assert sync.health()
    assert not source.mock_calls
