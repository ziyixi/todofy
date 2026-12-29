---
name: tracking-doc
description: 几个线程或 agent 一起做的项目，共同维护一份放在 git 里的进度文档：目标、定下的事、每个线程做到哪和下一步。开线程、开工、开 PR、合并、卡住、被叫停、收工、Ziyi 定了一件事、问项目进展、接手别人的工作时用。单独一件小事不用。
---

# 共同维护一份进度文档

一个项目只有一份。打开它就知道：这个项目要做成什么、定过什么、现在谁在做什么、做到哪、下一步是什么、卡在哪。它是平时一直在用的，不是额度
用完或者要交接时才补写的；一直是新的，换谁来接手就都不用另写交接。

它只装**现在**的事。做完的整节拿掉，经过留在 PR 和 git 历史里。长期有效的习惯和事实写进项目记忆或仓库的规则文件，不写在这里。

## 放在哪

- 项目某个仓库的 `tracking` 分支，里面只有 `TRACKING.md` 和改它的 `track.py`，没有代码，所以推上去不跑 GitHub Actions、不开 PR，马上就能看到。
- 项目里有任何不能公开的内容，就放在私有仓库。密钥、地址、金额和私人的事，放在哪个仓库都不写。
- 在哪个仓库，看项目说明、项目记忆或仓库的 `AGENTS.md` 里「进度文档」那一行。没有这一行就是还没有文档，告诉协调者，不要自己建。
- 项目里有网页要读它，就在共享文件夹里建一个 `tracking` 目录（Claude 项目里是 `/mnt/project-files/tracking`）。脚本每次写入和 `show` 都在那里
  留一份 `TRACKING.md`，只给读，改还是改分支上的。

## 第一次（只由协调者做）

1. 往 `tracking` 分支推要 Ziyi 同意过。没有说过就问一句，说明是所有线程共用、只放这两个文件的分支。
2. 取出文末的脚本。技能在磁盘上时不用手抄：`find ~/.claude/skills -path '*tracking-doc/SKILL.md'` 找到它，再跑
   `sed -n '/^# track.py/,/^```$/p' <找到的路径> | sed '$d' > /tmp/track.py`。
3. `python3 /tmp/track.py <检出的路径> init "<项目名>" "<目标，两三句话，写明做到什么算完>"`，再用 `decide` 把已经定下的事一条一条写进去。
4. 留一行指路，Claude 看项目说明或项目记忆，Codex 和 agy 看仓库的 `AGENTS.md`，两边都写：「进度文档：`<仓库>` 的 `tracking` 分支，用
   tracking-doc 技能维护，Ziyi 同意所有线程往这个分支推。」
5. 以后每次开线程都交代一句：「在进度文档里开你自己的一节，id 用 `<两三个英文词>`。」

## 每个线程

先拿到脚本：`git -C <检出的路径> fetch origin tracking`，再 `git -C <检出的路径> show FETCH_HEAD:track.py > /tmp/track.py`。然后只改自己那一节：

```sh
python3 /tmp/track.py <检出的路径> put login-page <<'EOF'
标题：登录页改成一步
谁：Claude，线程「登录页改成一步」
做什么：邮箱和密码放在同一页，旧的两步页面删掉
到哪了：页面写完，测试还差断网那一个；PR https://github.com/o/r/pull/12（草稿）
下一步：补断网测试，绿了就合并，再打开线上登录一次
卡在：无
EOF
```

- 新的一节六行都要有。以后只写变了的那几行，时间脚本自己填。每行不超过 300 字，放不下的写进 PR 说明。
- **什么时候改：** 开工、开了 PR、合并了、卡住或者不卡了、换了做法、要停下来等什么、被叫停。没有变化就不用改。
- **「下一步」写给一个没看过这个对话的人：** 做什么、在哪个分支或文件、做到什么算对。不要写「继续」。
- **「卡在」写清在等谁、等什么**，没有就写「无」。等 Ziyi 选或按的（发了选择卡也算）写「等 Ziyi …」，并在「下一步」里放上要打开的网址，没有
  就放这个线程的链接；Ziyi 答了马上改掉。
- 有 PR 的工作，PR 说明才是完整的记录，这里只放链接和一句话，不要抄两遍。没推上去的代码别人接不了，所以改这一节之前先推到自己的分支。
- **做完了** 就 `python3 /tmp/track.py <检出的路径> done login-page`。

## 目标和定下的事

- Ziyi 定了一件影响整个项目的事，听到的那个线程当场记一条，带上理由：`… decide "登录只留邮箱，因为短信要花钱"`。
- 改主意了就改原来那一条，不要再加一条相反的：`… swap "<原来的字>" "<新的字>"`。目标也这样改。
- 只记定下来的。还在商量的写在自己那一节的「卡在」。

## 协调者平时做的

开线程之前和收到汇报时看一遍 `… show`。末尾的 `OLD` 是三天没动过的：线程还在就让它更新，已经结束就替它 `done`。同一件事有两节就合成一节。
没有自己一节的小事在等 Ziyi，就替它开一节，Ziyi 答了就 `done`。

## 接手别人的一节

先看那一节和它的 PR、分支，再看「定下的事」。只把「谁」改成自己；打印的 `TAKEN from` 后面是没人做的、或者就是交给你的那
一节原来的人，才从「下一步」开始做，是别的人就把「谁」改回去。只接 Ziyi 或协调者交给你的，或者写明没人做的；别人正在做的
不要动，有话写在自己那一节里。Codex 和 agy 没有这个技能也能用：文档开头写了怎么取脚本。

## 几个人同时写

不用排队，也不用先打招呼。脚本每次都先取最新的，只换自己那一节；别人抢先推了，git 会拒绝，它就重新取一次再写。打印 `SAVED` 才算写进去，
`NOT SAVED` 后面是原因。推送因为没有权限被拒绝就照实说，不要绕。不要手工改整个文件再推，那样会盖掉别人刚写的。

## 改这个技能

原件和测试在 `ziyixi/todofy` 的 `skills/tracking-doc/`。要改先改那里，再让 Ziyi 保存新的一版。脚本变了，每个项目的协调者用新的那份跑一次
`… upgrade`，分支里的旧脚本才会换掉。

## track.py

```python
# track.py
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
```
