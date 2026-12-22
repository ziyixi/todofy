"""Newsletter's settings for the clean-host drill: this commit's, in place of the published ones.

A new host's settings volume is empty, and newsletter-config-sync fills it from the repository's `published` branch
(newsletter/src/newsletter/config_sync.py). It reads GitHub's public API without a credential, within an hourly limit
its address shares: a hosted runner's address is often over it, and without settings Newsletter does not start.

So the drill's copy of the bundle gives that pod one more init container, before its own: the same image and security
settings, whose program installs newsletter/content-config of the checkout and pins it. Newsletter's own two commands
then run as they are; with a pin the poller asks GitHub nothing.
"""

import copy
import json
from pathlib import Path

DEPLOYMENT = "newsletter-config-sync"
CONTAINER = "drill-settings"
CONFIG_MAP = "clean-host-drill-settings"
MOUNT = "/etc/clean-host-drill-settings"
FILE = "settings.json"
SOURCE = Path(__file__).resolve().parents[3] / "newsletter/content-config"
# Runs in Newsletter's image with that file's path; newsletter/tests/test_drill_settings.py runs it on the engine.
INSTALL = """\
import json, pathlib, sys
from newsletter import config_sync, content_config
given = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8"))
sync = config_sync.ConfigSync(config_sync.SyncSettings.from_env())
content_config.install_snapshot(sync.root, content_config.build_snapshot(given["files"], given["revision"]))
print(json.dumps(sync.pin()))
"""


def settings(source: Path, revision: str) -> str:
    """The commit and the text of every settings file by its path, as INSTALL reads them."""
    files = {
        path.relative_to(source).as_posix(): path.read_text(encoding="utf-8")
        for path in sorted(source.rglob("*"))
        if path.is_file()
    }
    if not files:
        raise ValueError("newsletter_settings_missing")
    return json.dumps({"revision": revision, "files": files})


def config_map(namespace: str, text: str) -> dict:
    return {
        "apiVersion": "v1",
        "kind": "ConfigMap",
        "metadata": {"name": CONFIG_MAP, "namespace": namespace},
        "data": {FILE: text},
    }


def install_first(runtime: dict) -> None:
    """Puts INSTALL before the init container that would fill the volume from GitHub."""
    (pod,) = (
        item["spec"]["template"]["spec"]
        for item in runtime["items"]
        if item["kind"] == "Deployment" and item["metadata"]["name"] == DEPLOYMENT
    )
    (initialize,) = pod["initContainers"]
    if initialize["args"] != ["initialize"]:
        raise ValueError("newsletter_settings_pod_changed")
    container = copy.deepcopy(initialize)
    container.update(name=CONTAINER, command=["python", "-c", INSTALL], args=[f"{MOUNT}/{FILE}"])
    container["volumeMounts"].append({"name": CONFIG_MAP, "mountPath": MOUNT, "readOnly": True})
    pod["initContainers"].insert(0, container)
    pod["volumes"].append({"name": CONFIG_MAP, "configMap": {"name": CONFIG_MAP}})
