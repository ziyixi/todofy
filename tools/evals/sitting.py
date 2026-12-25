"""One sitting of an exam: a directory with every request, the replies that came back and the result.

run.json      what is asked: the feature, split, model, effort, prompt and set, and the requests in order;
requests/     one JSON file a request, as the model gets it: id, model, effort, system, user, schema, max_output_tokens;
replies/      <id>.txt with the reply's text, empty when the model gave none to use, and <id>.usage.json where the
              transport knows what it cost, <id>.failed-<n>.usage.json for a try that failed after it was paid;
result.json   the scorecard, each question's verdict and the mistakes.

The requests hold the questions' text, mail included, so a sitting lies outside both repositories. A request with a
reply is never asked again: a sitting that stopped halfway goes on where it was.
"""

import json
import os
import subprocess
import tempfile
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from exams import ExamError

REPLY_SECONDS = 600
ROUTER = "https://models.ziyixi.science"
# The Router's reasons for a model that ran and gave nothing to use. An application counts such an item as not answered.
NO_ANSWER = ("MODEL_REFUSED", "MODEL_OUTPUT_LIMIT", "MODEL_INVALID_ANSWER")
# The Router's own limit for the owner's console is two calls at a time.
AT_ONCE = {"claude": 4, "api": 2}


@dataclass(frozen=True)
class Reply:
    """What a transport got back."""

    text: str
    usage: dict[str, Any]


class BilledError(ExamError):
    """A request that failed after the model was paid."""

    def __init__(self, message: str, usage: dict[str, Any]) -> None:
        super().__init__(message)
        self.usage = usage


class Sitting:
    """The directory of one sitting."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.plan: dict[str, Any] = {}

    def create(self, plan: dict[str, Any], requests: list[dict[str, Any]]) -> None:
        """Writes the requests, or opens the directory again when it holds the same sitting."""
        path = self.directory / "run.json"
        self.plan = {**plan, "requests": [{"id": one["id"], "items": one["items"]} for one in requests]}
        if path.exists():
            if json.loads(path.read_text(encoding="utf-8")) != self.plan:
                raise ExamError(f"{self.directory} holds another sitting; name a new directory")
            return
        for name in ("requests", "replies"):
            (self.directory / name).mkdir(parents=True, exist_ok=True)
        self.directory.chmod(0o700)
        for one in requests:
            asked = {name: value for name, value in one.items() if name != "items"}
            asked |= {"model": plan["model"], "effort": plan["effort"]}
            text = json.dumps(asked, ensure_ascii=False, indent=1)
            (self.directory / "requests" / f"{one['id']}.json").write_text(text, encoding="utf-8")
        path.write_text(json.dumps(self.plan, ensure_ascii=False, indent=1), encoding="utf-8")

    def open(self) -> dict[str, Any]:
        """Reads the plan of a sitting made earlier."""
        path = self.directory / "run.json"
        if not path.is_file():
            raise ExamError(f"no sitting in {self.directory}")
        self.plan = json.loads(path.read_text(encoding="utf-8"))
        return self.plan

    def request(self, name: str) -> dict[str, Any]:
        """One request as the model gets it."""
        return json.loads((self.directory / "requests" / f"{name}.json").read_text(encoding="utf-8"))

    def waiting(self) -> list[str]:
        """The requests without a reply."""
        return [one["id"] for one in self.plan["requests"] if not self._reply(one["id"]).exists()]

    def _reply(self, name: str) -> Path:
        return self.directory / "replies" / f"{name}.txt"

    def keep(self, name: str, reply: Reply) -> None:
        """Stores a reply; its text last, so an interrupted write is asked again."""
        usage = self.directory / "replies" / f"{name}.usage.json"
        usage.write_text(json.dumps(reply.usage), encoding="utf-8")
        partial = self._reply(name).with_suffix(".part")
        partial.write_text(reply.text, encoding="utf-8")
        partial.replace(self._reply(name))

    def bill(self, name: str, usage: dict[str, Any]) -> None:
        """Stores what a failed try cost; the request is still asked again."""
        replies = self.directory / "replies"
        tries = len(list(replies.glob(f"{name}.failed-*.usage.json")))
        (replies / f"{name}.failed-{tries + 1}.usage.json").write_text(json.dumps(usage), encoding="utf-8")

    def replies(self) -> list[dict[str, Any]]:
        """Every request's ids with its reply's text, null where none came."""
        asked = [(one, self._reply(one["id"])) for one in self.plan["requests"]]
        return [{**one, "text": path.read_text(encoding="utf-8") if path.exists() else None} for one, path in asked]

    def cost(self) -> float:
        """What the replies and the failed tries cost in dollars, as the Router billed them; the subscription's cost
        nothing."""
        files = (self.directory / "replies").glob("*.usage.json")
        return sum(json.loads(path.read_text(encoding="utf-8")).get("cost_usd", 0) for path in files)


def _json(done: subprocess.CompletedProcess[str], what: str) -> dict[str, Any]:
    try:
        value = json.loads(done.stdout)
    except ValueError:
        value = None
    if not isinstance(value, dict):
        raise ExamError(f"{what} gave no JSON ({done.returncode}): {(done.stderr or done.stdout).strip()[:300]}")
    return value


def by_claude(asked: dict[str, Any]) -> Reply:
    """One reply from the Claude subscription this machine's Claude Code is signed in to.

    The exam's prompt replaces Claude Code's own, no tool or customization is loaded, and an API key in the environment
    is taken away, so a call can never be billed to the API. A feature that names no effort gets the one the Router
    gives it (model-router/worker/src/providers/claude.ts), not Claude Code's own."""
    environment = {name: value for name, value in os.environ.items() if not name.startswith("ANTHROPIC_")}
    with tempfile.TemporaryDirectory() as empty:
        prompt = Path(empty) / "system.txt"
        prompt.write_text(asked["system"], encoding="utf-8")
        command = ["claude", "-p", "--safe-mode", "--no-session-persistence", "--tools", "", "--output-format", "json"]
        command += ["--model", asked["model"], "--system-prompt-file", str(prompt)]
        command += ["--effort", asked["effort"] or ("low" if "haiku" in asked["model"] else "medium")]
        command += ["--json-schema", json.dumps(asked["schema"], ensure_ascii=False)] if asked.get("schema") else []
        done = subprocess.run(
            command,
            input=asked["user"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=REPLY_SECONDS,
            cwd=empty,
            env=environment,
            check=False,
        )
    answer = _json(done, "claude")
    if answer.get("is_error"):
        raise ExamError(f"claude: {str(answer.get('result'))[:300]}")
    structured = answer.get("structured_output")
    text = json.dumps(structured, ensure_ascii=False) if structured is not None else str(answer.get("result", ""))
    return Reply(text, {"cost_usd": 0, "tokens": answer.get("usage", {}).get("output_tokens")})


def _login() -> str:
    """The owner's login of the Model Router, which `cloudflared access login` keeps on this machine for a week."""
    done = subprocess.run(
        ["cloudflared", "access", "token", f"--app={ROUTER}"], capture_output=True, text=True, check=False
    )
    token = done.stdout.strip()
    if done.returncode or token.count(".") != 2:
        raise ExamError(f"not signed in to the Model Router: run `cloudflared access login {ROUTER}`")
    return token


def by_api(asked: dict[str, Any]) -> Reply:
    """One reply from the paid API through the Model Router, as the owner's console: `cloudflared access login` of the
    Router comes first. The Router holds the provider's key, the console's monthly cap and the record of the call.

    Access lets everyone through to this path, since the applications call it too, and the Router looks at the login
    itself, in the browser's cookie; so `cloudflared access curl`, which signs in at Access, is refused here. The cookie
    goes to curl on its input, never as an argument that other programs can see."""
    body: dict[str, Any] = {
        "model": asked["model"],
        "input": asked["user"],
        "instructions": [{"text": asked["system"], "cache": True}],
        "effort": asked["effort"],
        "max_output_tokens": asked["max_output_tokens"],
        "timeout_ms": 110_000,
    }
    if asked.get("schema"):
        body["output_schema_json"] = json.dumps(asked["schema"], ensure_ascii=False)
    command = ["curl", "-sS", "-X", "POST", f"{ROUTER}/api/model/v1/generations:generate", "-H", "@-"]
    for header in (f"origin: {ROUTER}", "x-csrf-token: 1", "content-type: application/json"):
        command += ["-H", header]
    with tempfile.TemporaryDirectory() as private:
        sent = Path(private) / "body.json"
        sent.write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
        done = subprocess.run(
            [*command, "--data-binary", f"@{sent}"],
            input=f"cookie: CF_Authorization={_login()}\n",
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=REPLY_SECONDS,
            check=False,
        )
    answer = _json(done, "the Model Router")
    usage = answer.get("usage", {})
    billed = "estimated_cost_microusd" in usage
    paid = {"cost_usd": usage.get("estimated_cost_microusd", 0) / 1e6, "tokens": usage.get("output_tokens")}
    reason = answer.get("error", {}).get("reason")
    if reason in NO_ANSWER:
        return Reply("", paid | {"no_answer": reason})
    if "output" not in answer:
        refused = f"the Model Router refused: {json.dumps(answer)[:300]}"
        raise BilledError(refused, paid) if billed else ExamError(refused)
    if not billed:
        raise ExamError("the Model Router did not say what the call cost")
    return Reply(answer["output"], paid)


TRANSPORTS: dict[str, Callable[[dict[str, Any]], Reply]] = {"claude": by_claude, "api": by_api}


def answer_all(sitting: Sitting, by: str, budget: float, say: Callable[[str], None]) -> None:
    """Asks every waiting request, a few at a time. It stops at the first failure or when the budget is spent; the
    replies so far stay, so running the same command again goes on."""
    waiting = sitting.waiting()
    width = AT_ONCE[by]
    for start in range(0, len(waiting), width):
        spent = sitting.cost()
        if by == "api" and spent >= budget:
            raise ExamError(f"stopped: ${spent:.2f} spent of the ${budget:.2f} allowed")
        group = waiting[start : start + width]
        with ThreadPoolExecutor(width) as pool:
            running = {name: pool.submit(TRANSPORTS[by], sitting.request(name)) for name in group}
        failed: ExamError | None = None
        for name, future in running.items():
            try:
                reply = future.result()
                sitting.keep(name, reply)
                if reason := reply.usage.get("no_answer"):
                    say(f"request {name} has no answer: {reason}")
            except (ExamError, OSError, subprocess.TimeoutExpired) as error:
                failed = ExamError(f"request {name}: {error}")
                if isinstance(error, BilledError):
                    sitting.bill(name, error.usage)
        if failed:
            raise failed
        say(f"{min(start + width, len(waiting))}/{len(waiting)}")
