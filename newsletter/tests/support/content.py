"""One synthetic-for-tests content configuration, apart from the live one.

The tests that check the authored values read ``content-config/`` themselves
and belong to ``//newsletter:settings_check``; every other test takes this
sample, so a change to the authored values cannot alter what it checks.
"""

import pathlib

import newsletter.content_config as content_config
import newsletter.types as types

SAMPLE = pathlib.Path(__file__).resolve().parents[1] / "fixtures/content-config"
REVISION = "5" * 40
TEMPLATE = "templates/edition.html.j2"


def snapshot(revision: str = REVISION) -> types.Payload:
    """The sample bundle, built and validated like a published one."""
    return content_config.build_directory(SAMPLE, revision)


def template() -> str:
    """The sample email layout."""
    return (SAMPLE / TEMPLATE).read_text(encoding="utf-8")


def place(root: pathlib.Path, value: types.Payload) -> None:
    """Put a bundle where the engine reads it, as Flux does in production."""
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    content_config.write_snapshot(root / content_config.BUNDLE_FILE, value)


def install(root: pathlib.Path) -> types.Payload:
    """Activate the sample in one configuration directory."""
    value = snapshot()
    place(root, value)
    return value
