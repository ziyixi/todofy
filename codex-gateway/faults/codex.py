"""Codex as the gateway sees it: a program that answers JSON-RPC lines, each request with what the test's mock says.

The gateway's own launcher (_launch.py) supervises it, as it does the real program. Every request goes to the test as
`POST /<method>`; the answer is `{"result": …, "events": [[method, params], …]}`, `{"error": …}`, or `{"exit": code}`
to die on the spot. A mock that never answers is a Codex that hangs: the other requests still get theirs.
"""

import importlib.util
import json
import os
import pathlib
import sys
import threading
import types
import urllib.request

HERE = pathlib.Path(__file__)
LAUNCHER = HERE.parents[1] / "src" / "codex_gateway" / "_launch.py"
STAND_IN = "--stand-in"

lock = threading.Lock()


def send(message: dict) -> None:
    with lock:
        sys.stdout.write(json.dumps(message) + "\n")
        sys.stdout.flush()


def answer(origin: str, request: dict) -> None:
    call = urllib.request.Request(
        f"{origin}/{request['method']}",
        data=json.dumps(request.get("params")).encode(),
        headers={"content-type": "application/json"},
    )
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(call) as response:
        said = json.load(response)
    if "exit" in said:
        os._exit(said["exit"])
    send({"id": request["id"], **{key: said[key] for key in ("result", "error") if key in said}})
    for method, params in said.get("events", []):
        send({"method": method, "params": params})


def serve() -> None:
    origin = json.loads(pathlib.Path(os.environ["CODEX_HOME"], "auth.json").read_text())["codex"]
    for line in sys.stdin:
        request = json.loads(line)
        if "id" in request:
            threading.Thread(target=answer, args=(origin, request), daemon=True).start()


def launch() -> None:
    """Runs the gateway's launcher with this file in the place of the packaged program."""
    spec = importlib.util.spec_from_file_location("launch", LAUNCHER)
    assert spec is not None and spec.loader is not None
    launcher = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(launcher)
    package = types.ModuleType("codex_cli_bin")
    package.__dict__.update(bundled_codex_path=lambda: sys.executable, bundled_path_dir=lambda: None)
    sys.modules["codex_cli_bin"] = package
    sys.argv[1:] = [*sys.argv[1:3], str(HERE), STAND_IN]
    launcher.main()


if __name__ == "__main__":
    serve() if sys.argv[1:] == [STAND_IN] else launch()
