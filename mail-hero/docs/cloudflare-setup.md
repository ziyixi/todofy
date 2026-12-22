# Mail Hero 配置、预算与恢复

应用使用 D1、私有 R2、SQLite Durable Object Alarm、Assets 与 Access；账户运行在 owner 授权的 Workers Paid 套餐下（并设接近 0 的账户消费上限），用量留在账户含量内。当前权威配置是 [`wrangler.toml`](../wrangler.toml) 顶层；个人值与开关经[发布包装器](ci-cd.md)注入。资源由根 `infra/` 的受控流程管理，现有部署不重新创建资源或生成新密钥。

## 1. 运行边界

普通 email/fetch handler 只做短小校验与流式保存，MIME 解析交给 Alarm。代码保留原件、parts、头部、嵌套、正文和附件预算，不因账户升级而放松请求内 CPU/内存边界。25 MiB 是原件接受上限，复杂 MIME 的实际 CPU/内存仍须验证。

本地检查使用 `bazel test //mail-hero:check`，发布归档用 `bazel build //mail-hero`。CPU 回归保持独占，所有 fixture 是合成邮件。官方平台限额与计费以 [Workers](https://developers.cloudflare.com/workers/platform/limits/)、[DO](https://developers.cloudflare.com/durable-objects/platform/limits/)、[D1](https://developers.cloudflare.com/d1/platform/limits/)和[R2](https://developers.cloudflare.com/r2/pricing/)的当前说明为准。

## 2. 预算保护

账户按低成本运行，不引入新的收费产品；容量与预算提醒不能替代账户消费上限或实测核对。

- 默认逻辑容量 5 GiB、每 UTC 日 300 封和 256 MiB 原件。DO 在写 R2 前原子预留额度，D1 故障时仍生效；超过预算暂时拒绝接收，不能据此保证上游重投。
- 预留前先按信封发件人与收件服务器（mx.cloudflare.net）自己最上方的认证头给邮件分级（`sender-class.ts`）：信封发件人是 owner
  地址或其 `+caf_=` 转发形式、且该头显示同域 SPF 通过的为 `trusted`，其余为 `untrusted`。`INGEST_SENDER_POLICY`（wrangler.toml）
  默认 `observe`，只计数（status 的 `ingest_today_trusted`、`ingest_today_untrusted`、`ingest_today_unverified`）；`enforce` 另给
  `untrusted` 每日 30 封/32 MiB、每个信封发件人 5 封的份额，容量达 85% 时不再接收，超出即永久拒收（`intake.ts`）。协调器
  只存类别、认证头种类和信封发件人的加盐摘要，30 天后随额度记录删除。
- 协调器按原因（`daily_limit`、`capacity`、`sender_limit`）记录每天拒绝的预留，status 报 `ingest_rejecting`（warning）；转发模式下
  36 小时没有保存任何真实邮件（金丝雀不经过收件）时报 `inbound_silent`（warning），提示检查来源邮箱的转发。
- 正文只索引 UTF-8 前16 KiB，UI 必须显示搜索范围；详情仍读取实际保留的内容。
- 失败、待处理和未对账邮件不为腾空间而删除。增长异常先保留来源副本与业务状态，按当前用量核对原因。
- 私有桶不开公开下载。数据、备份与其他项目共同占用账户额度。

## 2.1 保留与历史邮件

新邮件冻结 `raw_retention_days=7`、`content_retention_days=30`、`ledger_retention_days=180` 的策略快照。历史 NULL 策略只有 owner 预览确认后才纳入；缩短期限也要签名预览。

普通计时只在解析成功、无 review/策略错误或活动 claim、且所有要求的交付已确认时建立。原件先到期；其余内容到期走完整删除，保留非内容去重身份。晚到解析和中断删除必须受同一 tombstone/恢复约束。

尚未建立普通时钟、已有策略快照的已处理异常，才适用全局 `resolved_retention_days`（默认60天，可关闭）：无在途工作，最后一次送达之后的交付都已送达或被 owner 取消；从未送达时全部都须 owner 取消。期限不短于当前和冻结的正文期限，正文永久保留时也不清理。重试/取消重新计时，删除前原子复核；未处理失败和后来未取消的失败继续保留。完整谓词与并发回归由 `lifecycle.ts` 及其测试维护。

## 2.2 提醒

提醒通过 Ops signals 进入 Home 的统一运维视图，不再维护独立外部提醒 webhook。进程、容量、待处理、投递和备份新鲜度分别反映实际状态；不含邮件正文、地址或目标 URL。

## 2.3 运维入口（ops-v1）

`Ops` 只经同账户 service binding，默认 fetch/email 行为不变，无新增公共入口。status 是有界只读索引查询。输出与[根合同](../../contracts/ops-v1/README.md)一致。

shed guard 最长36小时，自动失效；仅推迟以下任务，距上次完整执行48小时仍运行到追上积压：

| 工作 | shed 下行为 |
| --- | --- |
| 收件、配额预留、原件、登记 | 保持 |
| 解析、投递、重试、阻断复查 | 保持 |
| 任务修复、容量对账、中断删除续做 | 保持 |
| 提醒、备份、canary 执行 | 保持 |
| `raw_reconcile`、`lifecycle_retention`、`canary_cleanup` | 有界推迟，进行中的盘点仍续页 |

`op_catalog` 能力：同一入口另有 `runOp`/`getOpRun`（[`ops.catalog.v1`](../../proto/ops/catalog/v1/op_catalog.proto)），运行记录存于协调器 SQLite（`ops_runs`：已启动的保留30天，被拒绝的保留1天），同一 `run_id` 幂等。共三个操作：`backup_now`、`retry_failed_deliveries` 不带 target/until，`pause_sending` 必须带 until。`backup_now`（立即备份）即每日原生快照，标记为手动：同样持有最长30分钟写入租约，期间暂停解析、投递、清理和管理写入，新邮件照常接收。手动快照不占定时快照的7日/4周保留位置，只另外保留最新一份；它也不改动每日计划，结束后定时快照按原时间执行（该时间已在其间经过时随即执行）。每个UTC日至多启动一次（`daily_cap`）；最近已有完整备份（`recent_backup`）、执行器等待人工重试（`manual_required`，操作从不清除此状态）、另一份快照进行中（`busy`）、维护模式、未配置备份桶，或部署变量 `NATIVE_BACKUP_ENABLED` 关闭自动备份时（`backup_disabled`：部署变量是它的上限，owner 的显式请求仍可执行）拒绝。`retry_failed_deliveries`（重试失败投递）就是 owner 的单次重试：沿用原事件 ID、冻结请求和目标 revision 再尝试一次，不生成新事件；每次最多 20 封，一条 D1 语句完成，下次尝试时间最早的先重试、再按收件时间从旧到新；重试后再次失败的排到其后，每次运行每个事件最多尝试一次。只重试真实邮件的最新事件，且该邮件没有已送达或在途的事件、无需复核、无策略错误；事件创建在 owner 的30天重试期内（超出自动重试的7天或48次）、请求仍在、目标是默认目标的当前 revision，失败原因是重试可能解决的（尝试期到期、结果未知、网络、超时、408/429/5xx 及路由类 404/405/3xx）。401/403、其他 4xx、目标或凭据无效、请求校验失败等结构性、认证和策略错误保持失败，留给 owner。重试的事件保留原创建时间，等待发送期间 `pending_stale` 会出现，`app.toml` 把它声明为该操作的预期信号。不暂停任何功能，执行期间快照切点等待；但重发与 owner 的单次重试相同、没有路由宽限：目标答 404/405/3xx 时其 revision 立即被阻断，6小时后自动复查，期间发往该目标的新邮件等待；与其他路由类阻断相同，8 次自动复查用完后保持阻断直到 owner 解除，操作不会在最后一次复查上运行。每个UTC日至多启动4次（失败的也算）；维护模式、发送被部署变量强制暂停（`force_send_paused`）或被 owner 暂停（`send_paused`）、快照持有写入租约（`backup_active`）、另一次在执行（`busy`）、非转发模式或无默认目标（`forwarding_off`）、目标暂停或归档（`endpoint_paused`）、revision 被阻断或到期的是最后一次自动复查（`endpoint_blocked`）或没有可重试的投递（`nothing_to_retry`）时拒绝。`pause_sending` 暂停期间也拒绝（`op_paused`）。`pause_sending`（暂停投递，T2）：到 until 前暂停向消费者投递，与 `FORCE_SEND_PAUSED` 相同，收件、解析和归档照常；until 必须提供且最多 24 小时后，until 不晚于现在即提前结束暂停（计数 `ended`）。暂停状态存于协调器 SQLite（`ops_pause`），不进 D1、不进备份；它只叠加在部署变量和 owner 开关之上，从不解除它们。暂停期间状态报告 `op_paused`（info，`seconds_left`），owner 界面显示投递已暂停，金丝雀读成 `paused`（与 `FORCE_SEND_PAUSED` 相同的 `send_paused`）；到期或提前结束后修复扫描随即重新安排等待的投递。带 target、不带 until、until 过远（`until_too_far`）或维护模式时拒绝。规则与顺序见[实现参考 §1、§2.7](../../contracts/ops-v1/IMPLEMENTATION.md#27-operation-runs)。

canary 沿用连接测试路径和稳定 run_id，带合同标记。暂停、维护、阻断、无目标或容量不足时不静默排队；消费者必须声明支持，且不能产生真实任务等副作用。owner 的普通连接测试仍会实际 POST 目标。

## 3. 资源与唯一配置

`DB`、`MAIL_STORE`、`BACKUP_STORE`、`COORDINATOR`、Assets、路由与公开 Access 身份都来自提交配置。根资源登记与清单必须一致；不添加并行生产配置、env 分支或 keep_vars。

新环境首次保持 archive 与强制暂停。`CREDENTIAL_KEY` 负责既有密文/动作签名，快照不包含它；修改不是透明轮换。秘密只通过既有私有授权流程提供，公开资料不记录其值或保管步骤。

## 4. Access 与浏览器

UI 在固定 Custom Domain，Worker 另行校验 Access JWT。owner/alias 是同一人的精确身份；不能放宽到所有提供商用户。浏览器写入先校验 Origin/固定 CSRF 头再读正文。下载保持私有、no-store/nosniff，HTML 禁脚本/禁外网。细节由 `security.ts` 与共享 edge-auth SPEC 维护。

## 5. 专用收信子域

只使用获准的专用子域与精确收信规则，不启用 catch-all，不修改根域既有 MX/TXT/DKIM 或主邮箱。DNS、API ready 与控制台显示是不同观察；不能为消除根域提示而重做会覆盖主邮箱的 onboarding。来源转发由 owner 在正规邮箱流程中配置并保留来源副本。

## 6. 验收与消费者

先用合成邮件验证持久接管、中文/MIME、截断/省略、25 MiB边界、故障重试、重复Alarm、删除不复活和鉴权。来源自动转发、实际账户用量和真实消费者业务另外验收，不能由本地构建或一次HTTP 2xx推断。

消费者只允许精确公网 HTTPS 目标；Access service identity与业务 Bearer/Basic 各自独立。相同事件/bytes必须持久去重。Mail Hero“已交付”只表示消费者接管；当前 Todofy/Tasks 边界见[接入合同](todofy-integration.md)。

## 8. 原生备份

每日快照复用 DO Alarm，最长30分钟租约暂停解析/交付/清理/API写入，新邮件进入下一份。新副本是普通 v2 文件，不增加加密或恢复密钥；全量读回/引用校验及 durable commit 通过后才登记成功与轮转。具体[格式与接口](native-backup.md)、[下载/恢复](../deploy/backup/README.md)分别维护。

## 9. 恢复

账户没了时不用在这里做什么：新账户的 Mail Hero 在收第一封信之前自己从 Dropbox 的第二副本恢复（[自动恢复](native-backup.md#自动恢复)）。
要准备的是原来的 `CREDENTIAL_KEY`、连好 Dropbox 的存储应用，以及最后才设置的源邮箱转发。只在本机查看一份快照用
[下载/恢复工具](../deploy/backup/README.md)，结果保持停发。

stateful binding 切换需独立审核；生产发布只提升同一编译归档，不临时从源码重打包。D1 Time Travel 仅覆盖 D1，同账户桶也不等于账户外恢复。实际恢复、路由切换和 RPO/RTO 单独取证，历史范围见[验收记录](verification-native.md)。
