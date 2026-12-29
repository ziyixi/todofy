"""One progress document that all threads and agents of a project keep together, each only its own section.

track.py CHECKOUT init "<project>" "<goal>"   make the branch `tracking`: TRACKING.md and this file, nothing else
track.py CHECKOUT show                        print the document; OLD lines name sections untouched for three days
track.py CHECKOUT put <id>                    change your section: on stdin only the lines that changed, `到哪了：…`
track.py CHECKOUT done <id>                   take your section out; what it led to is in the pull request
track.py CHECKOUT decide "<what, and why>"    add one dated line under 定下的事
track.py CHECKOUT swap "<old>" "<new>"        correct the goal or a decision: <old> must occur there exactly once
track.py CHECKOUT upgrade                     put this newer track.py on the branch in place of the old one

CHECKOUT is the path of any checkout of the repository; its files, index and branch stay as they are. A push that
another writer beat is refused by git: it then reads the new text and applies its own change to that, so nobody's text
is lost.

Where the project's shared folder has a folder `tracking`, each change and each show leaves a copy of the document
there, for a page of the project to read. The branch stays the only place to write.
"""

import calendar
import contextlib
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import NoReturn

FILE, STAMP = "TRACKING.md", "%Y-%m-%dT%H:%MZ"
BRANCH = "tracking"
FIELDS = ("谁", "做什么", "到哪了", "下一步", "卡在")
LONGEST = 300
SHARED = Path(os.environ.get("PROJECT_FILES", "/mnt/project-files"), "tracking")
HEAD = """# {project}：进度

> 几个线程和 agent 共同维护，每个只改自己那一节：开工、开 PR、合并、卡住、停下时就改，做完整节拿掉。
> 接一节：只接写明没人做的，或者 Ziyi 交给你的。先 `put` 一行「谁：<你>」，看它打印的 `TAKEN from`：
> 是没人做的就动手，是别人就把「谁」改回去，那一节刚被接走。
> 时间是 UTC。不写密钥和私人的事。
> 用这个分支里的 `track.py` 改，不要整篇重写，也不用开 PR。在这个仓库的检出里跑 `git fetch origin {branch}`，
> `git show FETCH_HEAD:track.py > /tmp/track.py`，再 `python3 /tmp/track.py . show`；它开头的说明里有全部命令。

## 目标

{goal}

## 定下的事

## 进行中
"""


def refuse(why: str) -> NoReturn:
    sys.exit(f"NOT SAVED: {why}")


def git(checkout: str, *args: str, given: str | None = None) -> str:
    out = subprocess.run(["git", "-C", checkout, *args], input=given, capture_output=True, text=True, check=False)
    if out.returncode:
        raise RuntimeError(f"git {args[0]}: {out.stderr.strip()}")
    return out.stdout


def own_top(checkout: str) -> None:
    """Refuse a folder inside another checkout: in an empty submodule git would write to the parent's repository."""
    top = git(checkout, "rev-parse", "--show-toplevel").strip()
    if not Path(top).samefile(checkout):
        refuse(f"{checkout} is part of the checkout {top}; if it is an empty submodule: git submodule update --init")


def newest(checkout: str) -> str:
    for attempt in range(5):
        try:
            git(checkout, "fetch", "-q", "--no-tags", "origin", f"+refs/heads/{BRANCH}:refs/remotes/origin/{BRANCH}")
            break
        except RuntimeError as error:  # another process in the same clone may hold the ref for a moment
            if "lock" not in str(error) or attempt == 4:
                raise
            time.sleep(1 + attempt)
    return git(checkout, "rev-parse", f"refs/remotes/origin/{BRANCH}").strip()


def push(checkout: str, files: dict[str, str], parent: str | None, message: str) -> None:
    blobs = {name: git(checkout, "hash-object", "-w", "--stdin", given=text).strip() for name, text in files.items()}
    kept = git(checkout, "ls-tree", parent).splitlines() if parent else []
    rows = [row for row in kept if row.split("\t")[1] not in blobs]
    rows += [f"100644 blob {blob}\t{name}" for name, blob in blobs.items()]
    tree = git(checkout, "mktree", given="\n".join(rows) + "\n").strip()
    commit = git(checkout, "commit-tree", tree, *(["-p", parent] if parent else []), "-m", message).strip()
    git(checkout, "push", "--quiet", "origin", f"{commit}:refs/heads/{BRANCH}")


def change(checkout: str, message: str, edit: Callable[[str], str], file: str = FILE) -> None:
    seen = newest(checkout)
    while True:
        text = edit(git(checkout, "show", f"{seen}:{file}"))
        try:
            push(checkout, {file: text}, seen, message)
        except RuntimeError as error:
            time.sleep(1)
            before, seen = seen, newest(checkout)
            if seen == before:  # nobody was faster, so trying again would not help
                refuse(str(error))
        else:
            print(f"SAVED {message}")
            if file == FILE:
                share(text)
            return


def share(text: str) -> None:
    if SHARED.is_dir():
        with contextlib.suppress(OSError):  # the change itself is saved; the next one or a show writes the copy again
            (SHARED / FILE).write_text(text)


def section(text: str, name: str) -> re.Match[str] | None:
    return re.search(rf"^### {re.escape(name)} · .*\n(?:(?!##).*\n?)*", text, re.MULTILINE)


def put(text: str, name: str, given: str) -> str:
    if not re.fullmatch(r"[a-z0-9]+(-[a-z0-9]+)*", name):
        refuse(f"the id {name!r} must be lowercase words joined by hyphens")
    changed = {}
    for line in filter(str.strip, given.splitlines()):
        key, _, value = re.sub("[:：]", "：", line.strip().removeprefix("- "), count=1).partition("：")
        if key not in ("标题", *FIELDS) or not value.strip():
            refuse(f"not a line I know: {line!r}. Each line is one of 标题 {' '.join(FIELDS)}, then ： and the text")
        if len(value) > LONGEST:
            refuse(f"{key} has {len(value)} characters, at most {LONGEST}: details belong in the pull request")
        changed[key] = value.strip()
    if not changed:
        refuse("nothing on stdin")
    old = section(text, name)
    fields = dict(re.findall(r"^- (\S+?)：(.*)$", old.group(), re.MULTILINE)) if old else {}
    if old:
        fields["标题"] = old.group().splitlines()[0].split(" · ", 1)[1]
        if all(changed.get(key, fields[key]) != fields[key] for key in ("标题", "谁")):
            refuse(f"{name} is «{fields['标题']}» of {fields['谁']}. Other work takes its own id, a takeover only 谁")
    fields |= changed
    if missing := [key for key in ("标题", *FIELDS) if key not in fields]:
        refuse(f"there is no section {name} yet, and a new one also needs: {' '.join(missing)}")
    fields["更新"] = time.strftime(STAMP, time.gmtime())
    new = (
        f"### {name} · {fields['标题']}\n\n" + "".join(f"- {key}：{fields[key]}\n" for key in (*FIELDS, "更新")) + "\n"
    )
    return text[: old.start()] + new + text[old.end() :] if old else text.rstrip("\n") + "\n\n" + new


def holder(text: str, name: str) -> str:
    old = section(text, name)
    return re.findall(r"^- 谁：(.*)$", old.group(), re.MULTILINE)[0] if old else ""


def put_section(checkout: str, name: str, given: str) -> None:
    held: list[str] = []  # who had the section before and after, in the text that the push replaced

    def edit(text: str) -> str:
        new = put(text, name, given)
        held[:] = [holder(text, name), holder(new, name)]
        return new

    change(checkout, f"{name}: update", edit)
    if held[0] and held[0] != held[1]:
        print(f"TAKEN from «{held[0]}»")


def done(text: str, name: str) -> str:
    old = section(text, name)
    return text[: old.start()] + text[old.end() :] if old else refuse(f"there is no section {name}")


def decide(text: str, line: str) -> str:
    before, mark, after = text.partition("## 进行中")
    before = before.rstrip()
    gap = "\n" if before.splitlines()[-1].startswith("- ") else "\n\n"
    return f"{before}{gap}- {today()} {' '.join(line.split())}\n\n{mark}{after}"


def swap(text: str, old: str, new: str) -> str:
    before, mark, after = text.partition("## 进行中")
    if not old or before.count(old) != 1:
        refuse(
            f"the old text occurs {before.count(old)} times in the goal and the decisions, it must occur once: {old!r}"
        )
    at = before.index(old)
    start = before.rfind("\n", 0, at) + 1
    dated = re.sub(r"^- \d{4}-\d\d-\d\d ", f"- {today()} ", before[start:at])
    return before[:start] + dated + " ".join(new.split()) + before[at + len(old) :] + mark + after


def today() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime())


def show(checkout: str) -> None:
    text = git(checkout, "show", f"{newest(checkout)}:{FILE}")
    print(text)
    share(text)
    for name, at in re.findall(r"^### (\S+) · (?:(?!###).*\n)*?- 更新：(\S+)", text, re.MULTILINE):
        days = (time.time() - calendar.timegm(time.strptime(at, STAMP))) / 86400
        if days >= 3:
            print(f"OLD {name}: not touched for {days:.0f} days")


def init(checkout: str, project: str, goal: str) -> None:
    if git(checkout, "ls-remote", "origin", f"refs/heads/{BRANCH}"):
        refuse(f"the branch {BRANCH} is there already: use show")
    text = HEAD.format(project=project, goal=goal, branch=BRANCH)
    push(checkout, {FILE: text, "track.py": Path(__file__).read_text()}, None, "Start the progress document")
    print(f"MADE {FILE} on the branch {BRANCH}")


def main(checkout: str, command: str, *rest: str) -> None:
    own_top(checkout)
    match command, *rest:
        case "show", *none if not none:
            show(checkout)
        case "init", project, goal:
            init(checkout, project, goal)
        case "put", name:
            put_section(checkout, name, sys.stdin.read())
        case "done", name:
            change(checkout, f"{name}: done", lambda text: done(text, name))
        case "decide", line if line.strip():
            change(checkout, "decide", lambda text: decide(text, line))
        case "swap", old, new:
            change(checkout, "swap", lambda text: swap(text, old, new))
        case "upgrade", *none if not none:
            change(checkout, "upgrade track.py", lambda _: Path(__file__).read_text(), "track.py")
        case _:
            sys.exit(__doc__)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    try:
        main(*sys.argv[1:])
    except RuntimeError as problem:
        refuse(str(problem))
