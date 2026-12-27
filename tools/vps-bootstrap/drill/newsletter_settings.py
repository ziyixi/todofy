"""Newsletter's settings for the clean-host drill: this commit's bundle in ConfigMap/settings-newsletter.

On a real VPS, Flux populates ConfigMap/settings-newsletter from the signed settings-newsletter OCI artifact.
In the offline clean-host drill Flux releases are suspended, so the drill populates ConfigMap/settings-newsletter
directly in foundation.json with this commit's newsletter/content-config bundle before Deployment/newsletter starts.
Standard library only.
"""

import hashlib
import json
import re
from pathlib import Path

CONFIG_MAP = "settings-newsletter"
FILE = "bundle.json"
SOURCE = Path(__file__).resolve().parents[3] / "newsletter/content-config"
EDITORIAL_KEYS = ("max_public_items", "max_research_items", "max_deep", "max_research_candidates")
_EDITORIAL_LINE = re.compile(r"^\s*([a-z_]+)\s*:\s*([0-9]+)\s*$")


def _canonical_json(value: object) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _editorial(text: str) -> dict[str, int]:
    parsed: dict[str, int] = {}
    for line in text.splitlines():
        stripped = line.split("#", 1)[0].strip()
        if not stripped:
            continue
        match = _EDITORIAL_LINE.fullmatch(stripped)
        if match is None or match[1] in parsed:
            raise ValueError("newsletter_editorial_invalid")
        parsed[match[1]] = int(match[2])
    if set(parsed) != set(EDITORIAL_KEYS):
        raise ValueError("newsletter_editorial_invalid")
    return parsed


def bundle(source: Path, revision: str) -> str:
    """Build the canonical bundle.json bytes for this commit's content-config directory."""
    files = {
        path.relative_to(source).as_posix(): path.read_text(encoding="utf-8")
        for path in sorted(source.rglob("*"))
        if path.is_file()
    }
    if not files or "editorial.yaml" not in files:
        raise ValueError("newsletter_settings_missing")
    header = {"schema_version": 1, "revision": revision, "files": files}
    digest = hashlib.sha256(_canonical_json(header).encode("utf-8")).hexdigest()
    return _canonical_json({**header, "digest": digest, "editorial": _editorial(files["editorial.yaml"])})


def config_map(namespace: str, text: str) -> dict:
    return {
        "apiVersion": "v1",
        "kind": "ConfigMap",
        "metadata": {"name": CONFIG_MAP, "namespace": namespace},
        "data": {FILE: text},
    }
