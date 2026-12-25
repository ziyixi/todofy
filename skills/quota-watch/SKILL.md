---
name: quota-watch
description: 盯住 Claude 套餐的 5 小时额度和每周额度：到线让项目里的线程自己停下，重置后自己接着跑。给项目的协调者和盯守线程用：要开几个线程一起干活、到线、重置、改额度线，或者 Ziyi 问 Claude 的额度还剩多少时。
---

# 盯额度

几个线程一起跑，5 小时额度两个小时就能用完。额度是整个账户共用的：一个项目用光了，别的项目、Ziyi 自己的对话和助理都跟着停。
所以每个项目自己盯、到线自己停、重置后自己接着跑，全程不用 Ziyi 出面。

这里只有两个角色：**协调者**（项目主对话）和一个**盯守线程**。普通线程不用这个技能，收到「先停」照做就行。

## 两条线

| 额度 | 默认的线 | 到线以后 |
| --- | --- | --- |
| 5 小时（`five_hour`） | 85% | 所有线程停下，重置后接着跑 |
| 每周（`seven_day`） | 90% | 这一周不再跑线程，只留定时任务；每周重置后接着跑 |

每个项目可以有自己的线，写在 `quota/settings.json`，例如 `{"five_hour": 0.7, "seven_day": 0.8}`，没有这个文件就用默认的。次要的项目
把线设低一点，它先停，重要的项目还能接着用。线只由 Ziyi 改。`quota` 目录放在项目的共享文件夹里，Claude 项目里是 `/mnt/project-files/quota`。

## 协调者

1. **开第一个干活的线程时，另开一个线程「盯住额度」**，一个项目只要一个。它只读数和传话，能选模型就选最便宜的（Haiku）。
   交代它：「用 quota-watch 技能，做这个项目的盯守线程，现在开始盯。」
2. **收到「到线」：** 给每个在干活的线程发下面这段话，把它们的 id 和标题记进 `quota/stopped.md`，再用一句话告诉 Ziyi：哪个额度到了多少，
   按 Ziyi 的时区几点自动接着跑。不用自己定提醒，盯守线程会叫你。

   > 额度到线，先停。停掉你开的子代理和后台命令，把没做完的代码推到你自己的分支，更新你的进度记录，然后结束这一轮，不要给自己定提醒。
   > 等我说继续再继续；这期间被 PR 或别的事件叫醒，也直接结束。Ziyi 直接跟你说话时照常回答。

3. **停着的时候** 不开新线程，定时任务照常跑。Ziyi 又交代了新的事，就记进 `quota/stopped.md`，告诉 Ziyi 几点开始做。Ziyi 说现在就做，
   或者改了线，就照做，改 `settings.json`，并叫盯守线程「现在读一次」。
4. **收到「可以继续」：** 让 `quota/stopped.md` 里的线程接着做，开始记在里面的新任务，然后删掉这个文件。
5. **收到「还在涨」：** 有线程没停。看是哪个还在动，再叫一次。
6. **收到「读不到」：** 在跑的线程接着跑，不再开新的，把原因告诉 Ziyi。
7. 别的线程都收工了，叫盯守线程停；再开线程时叫它开始。

想知道现在怎么样，跑 `python3 -I /mnt/project-files/quota/quota.py status`，它只看记录，不花额度，主对话里也能用。

## 盯守线程

1. **装脚本。** `quota` 目录里没有 `quota.py`，或者和文末的不一样，就用文末的写一份。技能在磁盘上时不用手抄：
   `find ~/.claude/skills -path '*quota-watch/SKILL.md'` 找到它，再跑
   `sed -n '/^# quota.py/,/^```$/p' <找到的路径> | sed '$d' > /mnt/project-files/quota/quota.py`。
2. **读一次：** `python3 -I /mnt/project-files/quota/quota.py read`。`reached` 是 `null` 就往下，不是就当作已经到线，照第 4 步的表做。
3. **开始盯：** 用后台命令（`run_in_background`，`timeout` 设 7200000）跑 `python3 -I /mnt/project-files/quota/quota.py watch`。再用
   `send_later` 给自己定一个 2 小时后的提醒「看看还在不在盯」，上一个还没到的先删掉。然后结束这一轮。脚本自己每 5 分钟读一次，接近线时每分钟
   读一次，不花对话；它一退出你就会被叫醒，所以不要轮询。
4. **脚本退出，看 `why`：**

   | `why` | 做什么 |
   | --- | --- |
   | `time_is_up` | 110 分钟到了，没有到线。回到第 3 步，不发消息 |
   | `five_hour`、`seven_day` | 发给协调者：「到线」，加上打印出来的那一行。删掉第 3 步的提醒，换成两个：10 分钟后，和 `wake_at`（重置时间加 3 分钟，重置时间是套餐自己报的） |
   | `bad_settings` | `settings.json` 写错了，没有在盯。把 `error` 发给协调者，改好马上回到第 3 步 |
   | `cannot_read` | 连续十次读不到。10 分钟后再试一次；还不行就发给协调者：「读不到」，加上 `error` |

5. **提醒到了：**
   - 2 小时那个：跑 `status`。`watching` 是 `false`，说明后台命令跟着容器没了，回到第 2 步。是 `true` 就什么都不做。
   - 到线后 10 分钟那个：读一次。比到线时多了 3 个百分点以上，发给协调者：「还在涨」。
   - `wake_at` 那个：读一次。`reached` 是 `null`，就发给协调者「可以继续」和两个数字，再回到第 3 步。还在线上，就按新的 `wake_at` 再定一个，
     时间变了的话告诉协调者；读不到，或者 `wake_at` 已经过去，10 分钟后再读一次。
6. **协调者说「现在读一次」**，就从第 2 步重新来。说停，就停掉后台命令，删掉提醒。

平时不给 Ziyi 发消息，话由协调者说。

## 要知道的

- 一次读数是用官方命令行 `claude -p` 发一个最小的请求，不到 0.0003 美元。读到的字段没有写在官方文档里，以后可能变；变了会报
  `cannot_read`，那时要改脚本。
- 只有线程里的命令行登录过，主对话里读不了数，所以盯守一定要是一个线程。
- `send_later` 是一次性的提醒，不算新建定时任务。不要为盯额度建重复的定时任务。
- 不要为了读额度去复制登录令牌、调用没有公开的接口或打开付费额度。
- 原件和测试在 `ziyixi/todofy` 的 `skills/quota-watch/`。要改先改那里，再让 Ziyi 保存新的一版。

## quota.py

```python
# quota.py
"""Watch the two limits of a Claude plan without spending a Claude turn.

quota.py read     take one reading, print it and add it to log.jsonl
quota.py watch    read until a limit reaches its line or 110 minutes are over, then print why and exit
quota.py status   what the log says, without a request: is a watch running, how full were the limits

settings.json and log.jsonl lie beside this file. Without settings.json the lines are 85% (5 hours) and 90% (week).
"""

import calendar
import contextlib
import json
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
STAMP = "%Y-%m-%dT%H:%M:%SZ"
LINES = {"seven_day": 0.90, "five_hour": 0.85}  # the week first: it lasts longer
NEAR = {"seven_day": 0.03, "five_hour": 0.20}  # this close to a line it reads every minute
ASK = ["claude", "-p", "ok", "--model", "haiku", "--output-format", "stream-json", "--verbose", "--max-turns", "1"]
ASK += ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--tools", "", "--system-prompt", "Reply ok."]
ASK += ["--no-session-persistence", "--setting-sources", ""]


def utc(seconds: float) -> str:
    return time.strftime(STAMP, time.gmtime(seconds))


class BadSettings(Exception):
    pass


def lines() -> dict[str, float]:
    path = HERE / "settings.json"
    text = path.read_text() if path.exists() else "{}"
    try:
        chosen = {**LINES, **json.loads(text)}
        if set(chosen) == set(LINES) and all(0 < line <= 1 for line in chosen.values()):
            return chosen
    except (TypeError, ValueError):
        pass
    raise BadSettings(f"settings.json takes only {sorted(LINES)}, each above 0 and up to 1, such as 0.85: {text}")


def read(by: str = "read") -> dict[str, Any]:
    chosen = lines()
    out = subprocess.run(ASK, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=90, check=False)
    events = [json.loads(line) for line in out.stdout.splitlines() if line.startswith("{")]
    limits = [event["rate_limit_info"]["unifiedWindows"] for event in events if event.get("type") == "rate_limit_event"]
    if not limits:
        raise RuntimeError(f"claude -p named no limits: {(out.stdout + out.stderr)[-300:]}")
    windows = limits[0]
    row: dict[str, Any] = {"at": utc(time.time()), "by": by, "reached": None}
    for name in LINES:
        row |= {name: windows[name]["utilization"], f"{name}_resets_at": utc(windows[name]["resetsAt"])}
        if row["reached"] is None and row[name] >= chosen[name]:
            row |= {"reached": name, "wake_at": utc(windows[name]["resetsAt"] + 180)}
    with (HERE / "log.jsonl").open("a") as log:
        log.write("\n" + json.dumps(row))  # the line break comes first, so that a line cut short spoils only itself
    return row


def watch(minutes: float = 110) -> dict[str, Any]:
    end, failed, row = time.time() + minutes * 60, 0, {}
    while True:
        pause = 30
        try:
            row, failed = read("watch"), 0
        except BadSettings as error:
            return {"why": "bad_settings", "error": str(error)}
        except Exception as error:  # noqa: BLE001 - one bad reading must not end the watch
            failed += 1
            if failed == 10:
                return {"why": "cannot_read", "error": repr(error)}
        else:
            if row["reached"]:
                return {"why": row["reached"], **row}
            pause = 60 if any(row[name] >= line - NEAR[name] for name, line in lines().items()) else 300
        if time.time() + pause >= end:
            return {"why": "time_is_up", **row}
        time.sleep(pause)


def logged() -> list[dict[str, Any]]:
    rows, path = [], HERE / "log.jsonl"
    for line in path.read_text().splitlines()[-200:] if path.exists() else []:
        with contextlib.suppress(ValueError):  # a line cut short
            rows.append(json.loads(line))
    return rows


def status() -> dict[str, Any]:
    rows = logged()
    if not rows:
        return {"watching": False}
    beats = [row for row in rows if row.get("by") == "watch"]
    watching = bool(beats) and minutes_since(beats[-1]) <= 15 and not beats[-1]["reached"]
    return {"watching": watching, "minutes_old": round(minutes_since(rows[-1])), **rows[-1]}


def minutes_since(row: dict[str, Any]) -> float:
    return (time.time() - calendar.timegm(time.strptime(row["at"], STAMP))) / 60


COMMANDS: dict[str, Callable[[], dict[str, Any]]] = {"read": read, "watch": watch, "status": status}

if __name__ == "__main__":
    print(json.dumps(COMMANDS[sys.argv[1]]()), flush=True)
```
