"""Clean-host drill writes ConfigMap/settings-newsletter that loads cleanly."""

import importlib.util as util
import json
import pathlib
import tomllib

import newsletter.app as application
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


def test_the_drill_builds_a_valid_configmap_bundle_for_this_commit(tmp_path):
    spec = util.spec_from_file_location(
        "newsletter_settings",
        ROOT / "tools/vps-bootstrap/drill/newsletter_settings.py",
    )
    drill = util.module_from_spec(spec)
    spec.loader.exec_module(drill)
    cm = drill.config_map(
        "personal-cloud", drill.bundle(sample.SAMPLE, sample.REVISION)
    )
    assert cm["metadata"] == {
        "name": "settings-newsletter",
        "namespace": "personal-cloud",
    }
    root = tmp_path / "settings-newsletter"
    root.mkdir()
    (root / drill.FILE).write_text(cm["data"][drill.FILE], encoding="utf-8")
    assert content_config.load_active(root) == sample.snapshot()
