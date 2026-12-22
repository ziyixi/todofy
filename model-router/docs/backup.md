# 请求记录备份与恢复

Router 每天 04:47 UTC 把已结束的请求记录和仍在保留期内的输入/输出复制到私有 `model-router-backups`，统计由这些
记录还原。任务的步骤、重试、清理和手动备份是各应用共用的 [`@ziyixi/backup-kit`](../../packages/backup-kit/README.md)；
`worker/src/backup.ts` 只写 Router 自己的部分：格式、列、正文和一份备份能留多久。

```text
backups/<任务开始时间>/requests/<n>.ndjson.gz   每行一条记录，按列排的 JSON 数组
backups/<任务开始时间>/bodies/<n>.ndjson.gz     每行 [正文在正文桶里的 key, 正文]
backups/<任务开始时间>/manifest.json            最后写：没有它的目录是没做完的
latest.json                                     {"key": "backups/<任务开始时间>/"}，在 manifest 之后写
```

- 时间在 `app.toml` 的 `[[jobs]]` 里（`model-router-backup`），由 `RouterEngine` 的 Alarm 执行：漏掉的一次会补上，
  连续三步失败后隔一小时再试，最多试 24 小时（[定时任务](../../docs/jobs.md)）。没有备份记录的新对象立刻备份一次。
- 备份期间推理照常。正在执行的调用留给下一份；先写记录、后写正文，所以备份里每条记录该有的正文都在。它不是整个
  数据库同一时刻的快照，`manifest.json` 的 `newest` 记下任务开始和结束时最新一条请求的时间。
- 任务开始时还没过期、记录写明有正文的才复制正文；这样的正文在桶里找不到时，这次备份失败，不会当作完整。
- manifest 写明每个文件的行数、字节数和 SHA-256。
- 不在备份里：供应商 key、HTTP 凭据、SDK state、短会话、正在执行的调用、私有批处理的对应表（`batches`）和预算越界
  记录（`budget_breaches`）。恢复后调用方读旧批次会得到 `BATCH_NOT_FOUND`，重新提交即可。

## 保留

代码只留最新 7 份完整的每日备份，每份新备份完成后删掉其余的和没做完的残片；还留最新一份手动备份，直到它比所留最旧的
每日备份还旧。正文因此在备份里最长约十四天（正文桶七天，加最旧备份的七天），这是 owner 选择的范围，所以这里不像其他
应用那样另外钉住演练证明过的那份。任务停了，代码不删留下的副本，直到被新副本取代。

2026-12 之前的格式在 `daily/` 和 `manual/` 下，代码不再读，也不删；桶的生命周期规则（`infra/storage.tf`）让它们满 7 天过期。
在那之前要恢复这种备份，见[旧格式的备份](#旧格式的备份)。

## 手动备份（backup_now）

Home 经 Ops 入口的 ops.catalog.v1 调 `backup_now`：用每日备份同样的步骤立即做一份，标成手动。不改每日计划；到期的每日
备份等它结束后继续。每个 UTC 日最多一次（失败的也算），有备份在进行、或 20 小时内已有完整备份时拒绝。运行账本
（`op_runs`）在 `RouterEngine` 的 SQLite 里，不在 D1、不进任何备份。

## 恢复演练

Router 的备份只在 R2（请求记录属 B 级数据，不做第二份），Storage 的月度演练够不到它，所以 Router 自己演练
（`worker/src/drill.ts`）：用 D1 里 `requests` 表自己的建表语句，在 `RouterEngine` 的 SQLite 里建一张临时表，把最新一份
备份的每个文件读回来，核对 SHA-256 和行数，记录逐行写进临时表，正文逐行检查 key 和内容，最后数一遍行数、删掉临时表。
它不写 R2 和 D1，日志只有结论和计数。

通过后 6 天再演练，失败后一天再试（发新版本后立刻再试）。6 天短于保留的 7 份，所以演练一直通过时，总有一份被证明可恢复的
备份还在（`contracts/backup-retention-v1` 第 4 条）。Ops 报 `restore_drill_failed`（最近一次演练失败）和
`restore_drill_stale`（7 天没有通过的演练），计数器 `restore_drill_age_hours` 是距上次通过的小时数。

Ops 另报 `backup_age_seconds`、`backup_failed`（最近一次任务失败）和 `backup_stale`（72 小时没有完整备份）。

## 恢复

在本机完成正规的 Wrangler 登录，使用 Node 26。数据目录必须在 checkout 外。先通过正常 IaC/bootstrap 准备一个新空 D1 和
新私有 R2 桶，停止调用方并保持 Router maintenance，然后在 `model-router/` 下：

```sh
node tools/backup-restore.ts download --out <外部目录>/restore --remote
node tools/backup-restore.ts config --database-name router-restore --database-id <uuid> --out <外部目录>/restore.toml
worker/node_modules/.bin/wrangler d1 migrations apply DB --config <外部目录>/restore.toml --remote
node tools/backup-restore.ts sql --in <外部目录>/restore --out <外部目录>/router-restore.sql
worker/node_modules/.bin/wrangler d1 execute DB --config <外部目录>/restore.toml --file <外部目录>/router-restore.sql --remote
node tools/backup-restore.ts texts --in <外部目录>/restore --bucket <新正文桶> --remote
node tools/backup-restore.ts verify --in <外部目录>/restore --config <外部目录>/restore.toml --remote
```

`download` 默认取最新一份，`--backup backups/<任务开始时间>` 指定一份；每个文件都按 manifest 核对。`config` 拒绝生产数据库，
`texts` 拒绝生产的两个桶，按原 key 写回正文。`verify` 逐行比对恢复后的表。中途断了，重跑同一条命令即可，已写入的行不会重复。
正文保留原来的过期时间，恢复不启动任何模型调用。

### 旧格式的备份

能恢复它们的是提交 `42146c912f73539b3708b064ab940fa9b0918913`：表结构没有变，用那一版的工具恢复出来的数据库和正文桶，
现在的版本可以直接用。新空 D1 和新正文桶照上面准备，`restore.toml` 和建表也用上面的 `config` 与 `d1 migrations apply`
两条命令，然后：

```sh
git worktree add --detach <外部目录>/old 42146c912f73539b3708b064ab940fa9b0918913
cd <外部目录>/old && pnpm install --frozen-lockfile && cd model-router
node tools/backup-restore.ts download --date YYYY-MM-DD --out <外部目录>/v1       # 手动备份用 --backup manual/<开始时间>
node tools/backup-restore.ts restore --in <外部目录>/v1 --config <外部目录>/restore.toml --bucket <新正文桶>
```

`restore` 只接受空数据库，最后核对行数和正文数。

### 之后

核对通过后，经正常 Actions 修改绑定并恢复处理。API key 不在备份中，按[部署手册](deployment.md)单独配置。

本地测试在真实 workerd 的 D1、R2 和 SQLite 上跑完整的一份备份、它的演练和恢复；生产备份与云端恢复的证据记录在
[验收](verification.md)。
