# 请求记录备份与恢复

Router 每天 04:47 UTC 把已完成的请求记录和仍在保留期内的输入/输出复制到私有
`model-router-backups`。统计由这些记录还原。首次 Home/Ops 读取会启动第一份备份。

每个 metadata 页最多 100 行、gzip 保存；每个正文步骤最多复制 10 个对象。DO 只保存一个小 cursor，
不按对象建立 SQLite 清单。正常调用继续执行，新开始的请求留给下一份备份。它是分页日志副本，
不承诺整个数据库的同一时刻快照。

```text
daily/YYYY-MM-DD/requests/00000.ndjson.gz
daily/YYYY-MM-DD/bodies/requests/<app>/<request-id>.json
daily/YYYY-MM-DD/complete.json
```

只有最后写出的 `complete.json` 表示这份复制完成。它包含页数、记录数、正文数、字节数和时间。
缺失应保留的正文会让本次备份失败，已有完成副本不覆盖。没有另加加密格式、hash 清单或备份执行框架。
供应商 key、HTTP 凭据、SDK state、短会话、正在执行的调用和私有批处理的对应表（`batches`）不在备份内；
恢复后调用方读旧批次会得到 `BATCH_NOT_FOUND`，重新提交即可。

保留由代码负责（`worker/src/backup.ts` 的 `planDailyPrune`），不靠桶的生命周期规则：每份每日副本完成后，
同一个 Alarm 先列出 `daily/` 和 `manual/`，保留最新 7 份完整的每日副本和正在写的那一份，删掉其余每日副本
（更旧的完整副本和失败任务的残片），以及开始日期早于所保留最旧每日副本的手动副本；之后每一步最多删
1,000 个对象，直到删完。代码只在新的完整每日副本完成后才删旧副本：每日任务停了，代码不删任何副本（备份桶
若仍声明过期规则，副本仍按其年龄过期）。每日照常运行时，正文在备份中最长仍约十四天（正文桶七天，加最旧副本
的七天），这是 owner 选择的范围；任务停摆期间，代码不删留下的副本及其正文，直到被新副本取代（同样受仍声明的
过期规则限制）。

Home 沿用 Ops 的 `last_backup_at` 和 `backup_age_seconds`；超过 26 小时没有完成备份会显示 `backup_stale`。
失败后可从 Cloudflare Alarm 错误查原因，下一天的触发会开始新的日期副本；不要把没有完成标记的目录用于恢复。

## 手动备份（backup_now）

Home 经 Ops 入口的 ops.catalog.v1 调 `backup_now`（`worker/src/ops-catalog.ts`，运维契约
`contracts/ops-v1/IMPLEMENTATION.md`）。它用每日备份同样的有界步骤立即复制一份，写在
`manual/YYYY-MM-DDTHHMMSSZ/`（开始时间，UTC）下，布局和完成标记与每日副本相同：

```text
manual/YYYY-MM-DDTHHMMSSZ/requests/00000.ndjson.gz
manual/YYYY-MM-DDTHHMMSSZ/bodies/requests/<app>/<request-id>.json
manual/YYYY-MM-DDTHHMMSSZ/complete.json
```

- 推理照常；和每日备份一样，期间开始的请求留给下一份。
- 完成后成为 Ops 报告的最近一次完整备份（`backup_stale` 随之消失），随后逐步删除其它 `manual/` 副本（较旧的
  完整副本和失败任务的残片），只保留最新一份；`daily/` 从不动。这份手动副本在它的开始日期早于所保留最旧的
  每日副本后，由每日副本完成后的清理删除（见上文）。
- 不改每日计划：04:47 UTC 的任务照常开始；手动任务进行时到期的每日任务等它结束后继续。
- 每个 UTC 日最多一次（失败的也算）；维护模式、手动任务进行中、每日任务 15 分钟内还在推进、或 20 小时内已有
  完整备份时拒绝。一个步骤连续失败 5 次（每次隔一分钟；下次尝试的时间记在运行上，更早的 Alarm 不算一次）后这次
  运行失败，记步骤的错误码或 `storage_error`。
- 运行账本（`op_runs`）在 `RouterEngine` 的 SQLite 里，与每日备份的 cursor 在一起：不在 D1、不进任何备份；
  恢复到新 D1 和新正文桶时它原样保留。已启动的运行保留 30 天、被拒绝的保留 1 天。

## 恢复演练

Router 的备份只在 R2（请求记录属 B 级数据，不做第二份），Storage 的月度演练够不到它，所以 Router 自己演练
（`worker/src/backup.ts` 的 `drillTurn`）。每份每日副本完成、清理也做完后，同一个 Alarm 在演练到期时开始一次：

1. 找最新一份有 `complete.json` 的每日副本，读它的计数；再从 D1 读 `requests` 表自己的建表语句，在 `RouterEngine`
   自己的 SQLite 里建同结构的临时表 `drill_requests`（同样的列、主键和 NOT NULL）。
2. 每一步读一页：gunzip、逐行检查（恢复工具会拒绝的行、正在执行的调用、列名或取值写不回去的行都算坏行），对
   仍在保留期内的正文逐个 `head`，再把这页的行按恢复工具的列逐行写进临时表。
3. 页读完后，记录数、正文数要等于 `complete.json`，正文总字节要相等，临时表行数也要等于记录数；然后删掉临时表。

演练只读 R2 和 D1 的建表语句，不写备份桶、不碰 D1 的数据。结论是 `ok`，或一个原因：`no_backup`、`manifest_invalid`、
`part_missing`、`gzip_invalid`、`row_invalid`、`count_mismatch`、`size_mismatch`；`provider_error`（R2 或 D1 连续三次
失败，每次隔一分钟）和 `scratch_error`（临时表建不起来）表示演练没能跑，不是备份有错。读到一半副本被清理掉
（期间又完成了 7 份更新的每日副本）就重新选最新一份。通过后 6 天再演练，其余结论一天后再来：6 天短于保留的
7 份每日副本，下一次演练时上一次证明可恢复的副本还在，所以演练一直通过时总有一份被证明可恢复的副本
（`contracts/backup-retention-v1` 第 4 条）。清理不另外钉住那份副本，因为钉住会让正文在备份里超过 owner 选的
约十四天。日志只有结论和计数（`{"event":"restore_drill",…}`），没有正文。

Ops 报 `restore_drill_failed`（警告：最近一次演练发现问题，`provider_error` 和 `scratch_error` 除外）和
`restore_drill_stale`（警告：7 天没有通过的演练，即上次证明可恢复的副本快被清理掉了；从第一次每日任务启用演练
算起），计数器 `restore_drill_age_hours` 是距上次通过的小时数。演练状态在 `RouterEngine` 存储的 `restore-drill` 键里，不进备份。

## 恢复

在本机完成正规的 Wrangler 登录，使用 Node 26。数据目录必须在 checkout 外。
以下命令只下载指定日期的完成副本，输出计数，不打印正文：

```sh
node model-router/tools/backup-restore.ts download --date YYYY-MM-DD --out /private/path/router-backup
```

要用手动副本时改用 `--backup manual/YYYY-MM-DDTHHMMSSZ`（两者只能选一个）。一份手动备份完成后会删掉
其它 `manual/` 副本：选定前在 Home 确认没有 queued 或 running 的 `backup_now` 运行，选定后立即下载，下载期间
不启动新的运行。维护模式只拒绝新的运行，不停止已接受的运行或它随后的清理。下载因对象缺失而中止
（`wrangler_operation_failed`）时，重新选最新的完整副本再下载。

先通过正常 IaC/bootstrap 准备一个新空 D1 和新私有 R2 桶；对新 D1 应用本仓库的 Router migrations。
建立只指向这个 D1 的独立 Wrangler config，绑定名为 `DB`。停止调用方并保持 Router maintenance 后执行：

```sh
node model-router/tools/backup-restore.ts restore --in /private/path/router-backup \
  --config /private/path/restore.toml --bucket model-router-restore-bodies
```

工具核对页数、记录数、正文数与总字节，拒绝非空目标表和原生产/备份桶名称；按原 key 写正文、按原列写
记录，再核对恢复数量。保留原正文过期时间，不启动任何模型调用。中断后重新建立空目标再执行即可。
确认新资源和计数后，经正常 Actions 修改绑定并恢复处理。API key 不在备份中，需要按部署手册单独配置。

测试用合成记录检查分页、本地 workerd 的真实 D1/R2 复制，以及新空 SQLite/正文桶恢复；
生产备份完成记录与实际云端恢复演练分别记录在根验收文档。
