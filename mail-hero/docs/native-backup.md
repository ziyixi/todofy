# Mail Hero 每日备份

每天由 Mail Hero 的现有 DO Alarm 把一份配套快照复制到私有 `BACKUP_STORE`。
没有新增服务、加密、公钥、密文分块或 VPS 依赖。

## 备份哪些东西

| 数据 | 位置 | 备份内容 |
| --- | --- | --- |
| 邮件索引、配置和投递记录 | D1 | schema 和有界分页数据 |
| 等待解析、重试、配额及 intake 边界 | SQLite DO | 恢复所需控制状态；不是复制内存或 timer |
| 邮件原件、正文、附件、冻结 payload | `MAIL_STORE` R2 | 原字节、原 key、HTTP/custom metadata |

数据库里没有正文和附件，所以完整 Mail Hero 备份需要配套的 R2 文件。

### 备份桶里的布局

| 位置 | 内容 |
| --- | --- |
| `snapshots-v2/<日期>/<ID>/` | 一份快照自己的文件：控制状态、schema、数据库页、源清单、删除清单，`manifest.json` 最后写 |
| `content/<字节的 SHA-256>.bin` | 邮件文件（原件、正文、附件、冻结 payload）的字节，相同的字节只存一份，由所有快照共用 |
| `verified-v2/<ID>.json` | 完成记录；只有它在，快照才算数 |

manifest 逐个列出邮件文件：逻辑路径 `objects/<原 key 的 sha256>.bin`、原 key、大小和 SHA-256；带 `shared: true` 的，字节在
`content/`。每天的快照因此只写当天新增的邮件字节，但仍把每个文件读完一遍：源文件读完得到 SHA-256，桶里已有的那份也读完
核对；损坏或缺失的当场从源文件重写。manifest 和完成记录里的大小、文件数仍按整份快照计。
2026-12-23 以前的快照没有这个标记，邮件文件都在自己的目录下（`objects/`），保持原样，照常读取、恢复和轮转。
代码和公开配置由同一 `BUILD_SHA` 对应的 Git 提交保留；Worker secrets 不导出到快照。
恢复新账户时按[秘密清单](../../docs/rebuild.md)单独恢复原密钥和凭据。

## 时间与两个设置

每天的时间写在 `app.toml` 的 `[[jobs]]`（`mail-hero-backup`，每日 `04:17` UTC），由任务框架（[docs/jobs.md](../../docs/jobs.md)）
决定何时运行、补跑和放弃，并记录每次的结果。

| 设置 | 来源 | 默认 |
| --- | --- | --- |
| `MAIL_HERO_NATIVE_BACKUP_ENABLED` | GitHub production variable，随正常 Actions 发布 | `true` |
| `NATIVE_BACKUP_MAX_BYTES` | `wrangler.toml` | 单次全部副本5GiB |

既有 `BACKUP_STORE` binding 继续使用。无需新增 secret 或付费产品。
关闭自动开关不会取消正在进行的复制；仍可明确请求一次备份。

## 一次执行的流程

1. 取得最长30分钟一致性租约，等待在途业务/API写入排空；暂停解析、投递、清理和管理修改。
   新邮件继续保存，属于下次快照；不用停止源邮箱转发。
2. 复制 D1/DO 与 R2 文件，桶里已有的邮件字节只核对、不再写；临时清单放在 R2，DO 每批只保存一次小游标。
   大对象流式复制，重启继续同一份快照。
3. 检查大小、hash及数据库引用；完整后写 manifest 和成功记录，再恢复正常处理。
4. 成功后才轮转：保留7个不同UTC日及4个不同ISO周；旧 v1 副本同样保留兼容。
   Home 经 Ops 入口的 `backup_now` 操作发起的手动快照（成功记录带 `trigger=manual`）不占这些位置，只另外保留最新一份；
   它也不改动每日计划，结束后定时快照按原时间执行（该时间已在其间经过时随即执行）。
5. 轮转之后，读出每份保留快照的 manifest，删掉 `content/` 里没有任何一份提到的字节。任何一份 manifest 读不到或哈希不符
   就什么都不删；失败只记 `cleanup_failed`，不影响这份快照，下一份再清。中途失败的快照写下的字节留给下一份用，用不上的也在
   这一步删掉。
6. 最后把这份快照已收录、超过60天的删除记录从 `deletion-journal/` 移进归档 `deletion-archive/`（一个文件至多1,000条），
   此时租约早已释放。每份快照因此只带最近60天的删除记录（上限40,000条，按默认收件上限每天300封、每封两条也够用），
   更早的删除在快照的数据库里已有标记，60天也长于 D1 Time Travel 的30天。记录只移动、从不丢弃：
   `GET /artifacts/deletions` 先答日志再答归档，恢复任何一份旧快照都能取得全部删除。移动失败只记
   `archive_failed`，不影响这份快照，下一份快照再移。删除时间同时写在对象元数据里，快照列清单即可读到，不再逐条读取；
   没有元数据的旧记录仍逐条读，直到移进归档。

### 每次 Alarm 做多少

一次 Alarm 工作满10秒、复制或读回满8MiB后不再开始新的一步（进行中的一步做完，例如一组里最后一个较大的对象）；
R2/D1调用至多400次（其中D1查询至多20次），剩余额度不够一步时也停下。下一次 Alarm 约1秒后。
Workers Free 对一次 DO 调用的限制是30秒CPU、15分钟、1,000次Cloudflare服务子请求（D1查询至多50次），
每次 Alarm 都远低于这些限制。
预算未用完就接着做下一步：数据库导出页不再限每次8页，对象清单页、删除清单页和引用检查也不再每次一页。
对象每组6个同时复制：字节已在桶里的每个2次R2调用（读源、读桶里那份），新的5次（再读一次源、写入、读回校验）。完成记录在内存中合并，
每次 Alarm 结束才把清单保存到 `native-work/<backup-id>/` 的 R2 临时文件，并更新一次 DO 游标。
两个交替文件保留当前批次与上批次，最终成功或失败清理后移除；不会在最终快照目录增加格式外文件。
原先逐对象写入、删除的 SQLite 清单不再用于新备份，D1 小分页的导出索引保持不变。
组内失败不前进游标，已完成文件随该批次保存，重启后接着复制。

历史长租约故障与工作清单优化见[写入验收](backup-write-verification.md)。合成2,500对象回归约束分步预算、崩溃续做和原租约，实际自然快照耗时仍单独观察。

临时故障在原租约内重试，超时释放业务暂停；整份失败后隔一小时再试一次，仍失败就等第二天，因为每份快照都会暂停解析和投递。
owner 在当天计划时间之后请求并完成的快照算作当天那一份，不再重复做。
缺文件/坏配置/超容量等结构错误暂停自动整批重跑，显示安全错误码，等待明确重试。
只有完整复制成功才更新 `last_backup_at`；Home 的过旧告警据此恢复，不能用部署成功替代。

## 第二副本

最新一份完整快照另有一份在 Dropbox：经存储应用的 `BackupObjects` 绑定 `BACKUP_COPIES`（props 为 `mail-hero`、
`mail-hero-copies`；`worker/src/second-copy.ts`，共用 `@ziyixi/backup-copy`），账户的 R2 丢失时仍有一份在别处
（[第二副本](../../docs/backup-second-copies.md)）。

- 只建新对象。manifest 里的对象文件按邮件存储的 key 命名（`objects/<key 的 sha256>.bin`），同一 key 的字节不会变，
  所以命名空间只在根目录 `objects/` 下各存一次，与 `BACKUP_STORE` 把字节放在哪里无关；复制跳过上一次完整复制的 manifest 已列出的对象文件，那份 manifest
  已不在 `BACKUP_STORE`（被轮转删掉）或还没有复制时，对命名空间的 `objects/` 列一次。之后是快照自己的控制文件和
  数据库页（在 `snapshots-v2/<日期>/<ID>/` 下），manifest 最后写；有 manifest 才算完整。每天大约是新邮件的原件、
  正文、冻结 payload 和附件，受每 UTC 日收件上限约束。
- 只在 Alarm 没有别的事时走一步：快照运行或持有租约、维护模式、有到期的任务或维护轮时都不走，所以复制不占用到期
  任务的 Alarm；一步进行中才到期的解析、投递、维护轮或快照最多等这一步结束（收件的 fetch 照常交错）。每步最多
  10 个对象或 32 MiB，相隔约 1 秒；只读 `BACKUP_STORE`、只调 `BackupObjects`，不查 D1、不读 `MAIL_STORE`，日志只有
  前缀、计数和错误码。Storage 只能新建：新建时 key 已在，大小和内容哈希都相同算已复制，否则以 `copy_conflict`
  结束、从不覆盖；列出命名空间时只比大小，上一份完整复制的 manifest 列出的对象文件直接跳过（同一 key 的字节不变）。
  失败的步骤 1 分钟后从停下的对象重试（先读元数据；列表从停下的那页续列，Storage 答 `CURSOR_INVALID` 才从第一页
  重列），连续 3 次以 `storage_error` 结束；失败的复制 1 小时后从停下处再试（没列完的列表从第一页重列），每份快照
  3 次。
- Home 的 Mail Hero 卡片在有完整复制后报 `second_copy_at_ms`、`second_copy_backup_at_ms`，并有两个告警：
  `second_copy_failed`（计入失败码）和 `second_copy_stale`（所复制的快照已超过 `backup_stale` 的 36 小时）。
  没有绑定就不复制、不报告。状态在 DO 的键值存储（`second_copy`、`second_copy_newest`），不在任何快照里。
- 滚动保留在最新 7 份完整快照之外还固定 Storage 最近一次演练通过的快照。每天一次，在 Alarm 没有别的事、副本空闲且最新快照
  已复制完时，列出 `snapshots-v2/`（每步至多 40 页，没列完下一步接着列，只记每份快照的一个文件，要退役的日期再单独列一次），
  留下最新 7 个 manifest（含刚复制的那份）；第 7 个所在的那天整天保留（快照名只按天
  排序，同一天的 id 是随机的，见 `contracts/backup-retention-v1`）。通过 `BackupObjects.provenBackup` 读取演练通过的前缀，
  仅退役更早日期中未固定的快照。固定清单缺失或清单根超过 8 个时暂停退役。再列 `objects/`，退役没有任何保留清单引用的对象。
  清单从 `BACKUP_STORE` 读，固定的清单若已轮换则从副本读回并核对版本。任一份读不到或内容哈希不符就不退役对象文件。
  退役写成一份 `storage-cleanup-v1` 清单
  （`.storage-cleanup/retention-<UTC 时间>.json`，最多 1,000 条、256 KiB，根是保留的 manifest），再调
  `BackupObjects.retire`：存储应用只对 `BACKUP_ROLLING_RETENTION` 列出的命名空间接受，每条重新核对后移进回收站，
  14 天宽限期后才删，期间可在存储控制台还原。进行中有复制开始或完成就丢掉这一轮、下次重来；存储忙时一小时后用
  同一份清单再问。状态在 DO 键值 `second_copy_retention`，日志只有错误码和条数
  （[滚动保留](../../docs/backup-second-copies.md#rolling-retention)）。
- 另一条快照链暂缓 60 天：迁到新账户（或协调器丢了状态）后，命名空间里还是旧账户的快照，可能是那些邮件仅存的
  一份。计划要退役的最新快照的 `cut_seq`（协调器的收件序号，只增不减）比刚复制的那份高，或读不出（存储应用还没有
  `get`、manifest 不在或没有序号），这一轮就什么都不退役，从第一次发现起暂缓 60 天，Home 报
  `second_copy_retention_held`（`lineage_changed` 或 `lineage_unchecked`、`hold_days_left`）。新账户照常用不到它：
  自动恢复带回了收件序号，新快照接着旧的数。它留给没有恢复就开始收件的账户（桶或库里已有邮件，或绑定被去掉）：期间按下面的
  方法从副本下载恢复；60 天后照常退役（再进回收站 14 天）。每次计划多读两份
  manifest：刚复制的那份从 `BACKUP_STORE`，要退役的最新一份经 `BackupObjects.get` 从命名空间。存储应用的月度演练每月取副本里最新一份完整快照，
  按 manifest 逐个文件（对象文件在命名空间根目录的 `objects/`）核对大小和 SHA-256，不灌库，所以只核对副本；本应用的恢复代码由
  [重建演练](../../tools/rebuild-drill/README.md)走
  （[恢复演练](../../storage/docs/restore-drill.md#native-snapshots)）。演练失败时上次通过的快照继续保留。
  成功记录改变时重新规划，Storage 处理清单时也要求当前固定的 manifest 是根。

## 自动恢复

新账户的 Mail Hero 自己从第二副本回来，不用下载、不用命令（`worker/src/native-restore.ts`，读副本的部分在
`native-restore-copy.ts`）。协调器第一次启动时若从没收过邮件，就先经 `BACKUP_COPIES` 列一次命名空间：

1. **没弄清之前什么都不做。** 不收新邮件（发件服务器会再试）、不接受修改、不解析、不投递、不清理、不备份；页面照常能看，
   顶上写着正在恢复，Home 报维护模式（`maintenance_mode`，带 `restoring`）。存储应用还没连 Dropbox 时答不出有没有副本，就每 5
   分钟再问，等多久都等：空着开张的账户以后就不能再恢复了。命名空间是空的，或存储应用说不认识这个应用，就立即正常开张。
2. **只进空的库和空的桶。** D1 里没有邮件、`MAIL_STORE` 是空的才恢复；已经设好的投递目标不算，会和恢复回来的并排留下。
3. 取最新一份有 manifest 的快照，一步一步做，每步是一次 Alarm（约 10 秒或 32 MiB 就停，隔约 1 秒）：先把邮件文件写回
   `MAIL_STORE`（原 key 和 metadata，R2 按 manifest 的 SHA-256 核对），再按引用顺序写 D1（每步至多 5 页），最后是协调器自己的
   任务、收件额度、容量账和收件序号。快照自己的文件都按 manifest 核对过才用。
4. 一步失败 1 分钟后再做，第三次起每 5 分钟一次；重做没有害处，文件写回同样的字节，已有的行不动。Home 上 `maintenance_mode`
   带着停住的原因：`storage_not_connected`（去存储应用连 Dropbox）、`storage_restoring`（存储应用自己还在恢复，等它）、
   `schema_newer`（快照的库比这个版本新，发布最新的 `main`）、`file_invalid` 或 `file_missing`（快照自己的文件坏了或少了）。

恢复回来的是那份快照的全部：邮件、附件、冻结的 payload、event ID、每次投递的结果、投递目标和设置、收件去重记录。已投递的还是
已投递，不会再发；还没投递的带着原来的 event ID 和字节继续等。快照之后、丢失之前投递过的那几封会再发一次，event ID 相同，
消费者认得。要知道的几件事：

- `CREDENTIAL_KEY` 必须是原来那一把，否则投递目标的凭据解不开，要在设置里重填。
- 快照之后（最多一天）收到的邮件不在副本里，只在来源邮箱；那之后删掉的内容会回来。
- 副本里缺了或坏了的邮件文件不挡住其余的：邮件的行照样回来，文件没有，个数在 Home 的 `restore_files_missing`。
- 快照自己的文件坏了就一直停着、不收件。要放弃恢复，发布一个没有 `BACKUP_COPIES` 绑定的版本（`wrangler.toml`），它立即空着开张；
  旧快照仍在 Dropbox，按下面的方法离线取。

离线看一份副本时，把快照目录和它的 manifest 列出的 `objects/…` 放回同一快照目录的 `objects/` 下，就是离线恢复要的完整快照
（下载工具在本机存成的样子）；完成记录可由 manifest 重建（哈希、大小、文件数）后按下面的流程恢复到本机目录。这只核对文件与复制来的
manifest 一致：没有以前下载时独立保存的 `receipt_sha256`，就没有独立的校验值。

## 查看与恢复

机器接口沿用既有 Backup Bearer + Access身份，前缀为 `/api/internal/backup`：

| 接口 | 作用 |
| --- | --- |
| `GET /native/status` | 当前phase、安全错误码、下次时间、是否需要人工重试 |
| `POST /native/run` | `{version:2,request_id:<UUID>}` 请求一次；同ID在30天内去重，更早的请求记录自动清理 |
| `GET /artifacts/list-v2` | 已完成副本清单 |
| `GET /artifacts/list-v2-objects`、`GET/HEAD /artifacts/object` | 已鉴权下载，精确路径、no-store/nosniff；清单先列快照自己的文件，再列它共用的邮件文件（`content/` 的 key 加 `path`，即 manifest 给它的路径） |
| `GET /artifacts/deletions` | 全部删除记录，分页；日志之后是归档 |

另有 `GET /writers` 列出 API 写入租约，`POST /reconcile-writer` 只在维护模式下按精确 ID 清理遗留租约。
请求中断（浏览器关掉、对象重启）留下的租约不用手动清：快照等待写入排空时，超过 15 分钟的租约算遗留，直接删掉再继续。
旧 v1 收集器的采集接口（begin、status、各导出、finish、cancel）已删除；快照导出只由 DO 内的执行器调用。

[下载/恢复工具](../deploy/backup/README.md)把快照保存到新的私有目录，校验后恢复到隔离目录。
新版不需要GPG。旧 v1 加密包仍使用原来的GPG恢复命令。
离线恢复保留 event ID/payload、应用及目标停发，结果只留在本机，用来查看和核对一份快照。
当前实际部署、成功快照及恢复测试分别记录在 [HANDOFF](../../HANDOFF.md) 所指的 `handoff/` 文件。

私有桶副本可以恢复应用误删/损坏；整个账户没了时由[自动恢复](#自动恢复)从 Dropbox 回来，秘密另从密码库放回。
轮转与容量检查用于控制成本，免费额度按账户共享；不自动升级Workers Paid。

## 2026-10-03 历史验收

`5837c0c` 分支及main完整CI通过，Mail Hero/Home发布通过。真实快照于23:06 UTC完成：
1,031文件、37,723,651字节，完成marker存在、数据库成功时间同步，下次04:17 UTC。
Home刷新后已清除备份过旧故障。当前数据复制成功，不代表5GiB满量或全新账户恢复演练完成。

## DO 写入验收

同一 workerd 合成数据、同一 DO 连续备份两次：1,000 个 R2 对象的第二次备份，
DO 写入从 6,434 降至 153（约减少97.6%）；包含索引写入和 `setAlarm`，不只统计 SQL 语句数量。
这不是生产账单的降幅；真实邮件处理仍会写 DO。R2 调用总量只小幅变化，D1 写入仍为一次 freshness 更新。
新快照已用现有 Python 恢复工具还原合成邮件、metadata 和原 event ID，恢复后保持停发。
具体数据、环境与发布记录见 [备份写入验收](backup-write-verification.md)。
