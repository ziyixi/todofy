"""The authored configuration's values, checked on every change to them.

`//newsletter:settings_check` runs this beside the other tests that read
`content-config/`; the released image validates the same files again before
they are published.
"""

import json
import pathlib

import newsletter.content_config as content_config
import newsletter.settings as newsletter_settings

ROOT = pathlib.Path(__file__).resolve().parents[2]
ALLOWED = ROOT / "packages/model-router-client/src/caller-models.json"


def test_the_authored_models_are_open_to_newsletter_in_the_router():
    snapshot = content_config.build_directory(
        ROOT / "newsletter/content-config", "a" * 40
    )
    assert content_config.MODELS_FILE in snapshot["files"]
    # Settings that no run may take from here: the bundle must name them all.
    chosen = content_config.run_models(
        newsletter_settings.Settings(model="unset", writing_model="unset"),
        snapshot,
    )
    allowed = json.loads(ALLOWED.read_text())["newsletter"]["generate"]
    assert {chosen.model, chosen.writing_model} <= set(allowed)
    assert {job for job, _ in chosen.efforts} == set(
        newsletter_settings.EFFORT_PURPOSES
    )
