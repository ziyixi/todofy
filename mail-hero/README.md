# Mail Hero

Mail Hero 是个人使用的邮件收件箱和通用 webhook 服务，完全运行在 **Cloudflare Workers + D1 + 私有 R2 + SQLite Durable Object Alarm** 上：账户是 owner 授权的 Workers Paid，用量留在账户含量内。React UI 由同一 Worker 托管，登录使用 Cloudflare Access。每天约 50–100 封邮件、一个固定收信地址，Todofy 是独立的可选消费者。

```mermaid
flowchart LR
    A[Gmail / Exchange 转发] --> B[Email Routing]
    B --> C[Worker 流式接收]
    C --> D[(私有 R2 原件与内容)]
    C --> E[Durable Object 持久任务与 Alarm]
    E --> F[(D1 索引和交付状态)]
    E --> D
    E --> G[通用 webhook 消费者]
    H[Access 登录后的收件 UI] --> F
    H --> D
```

原件先保存，解析和投递随后进行。普通 Email Worker 保持短小；MIME 解析由 Durable Object Alarm 执行，不在请求内解析整封邮件。原件、解析正文、附件和冻结事件放在 R2，D1 保存查询字段、状态和去重记录。重试沿用同一事件 ID，消费者需要自行持久接管和去重。

首次初始化时仅归档且强制暂停自动投递，不自动删除邮件。唯一收信地址通过 Worker 的 `RECEIVE_ADDRESS` 配置；没有地址管理平台，也不需要原邮箱密码。UI 是「邮件」套件里的来信、投递（概览、记录、Webhook 目标）和收件设置：来信上面是每天来了多少的图，用来选时段，下面左边按 Mailsort 的分级分组，每封配 Todofy 的一句话，右边是打开的那封信；投递概览是一张按目标、按时段的统计图，点开一格看那段时间的尝试，「记录」按时段一行一条地列出每次投递。消费者接入与转发验收见 [Mail Hero → Todofy](docs/todofy-integration.md)。

来信和投递记录的相对日期按浏览器本地日更新，跨日切回页面会重新查询。页面保持可见时每 15 分钟检查日期。
指定起止日期和来信的后续分页仍沿用打开时的区间。投递概览的“停着”只计算仍需处理的来信。
同一封信多次失败只算一封。另一次投递已接管或正在进行时，历史失败仍保留在记录里。

## Build and check

```sh
bazel test //mail-hero:check
bazel build //mail-hero
```

构建/检查脚本使用相同的 Bazel 依赖；交互式开发保持本地绑定。工具安装见[根依赖指南](../docs/dependencies.md)。

## 开发与部署

需要 Node.js 26 与仓库根目录固定的 pnpm。生产配置是提交的 [`wrangler.toml`](wrangler.toml)（顶层即生产）；个人值与运维开关不提交，由 Deploy 工作流发布时经 `deploy/deploy-vars.mjs` 注入。本地开发只用本地绑定，把 [`.dev.vars.example`](.dev.vars.example) 复制为 `.dev.vars`。

预算保护、保留策略、资源与 Access、专用收信子域、验收和恢复见 [Cloudflare 设置说明](docs/cloudflare-setup.md)。原生模块与配置合同见 [worker/README.md](worker/README.md)。

正式发布使用单仓库根目录的 [GitHub Actions CI/CD](docs/ci-cd.md)：`main` 上影响本应用发布归档的改动通过 `CI gate` 后，由 Deploy 发布原生 Worker 和网页。应用无需自建服务器；[原生备份](docs/native-backup.md)复用 Cloudflare DO/R2 执行；[离线恢复工具](deploy/backup/README.md)保留旧格式兼容，不依赖 VPS。Todofy 位于同一仓库的 [`todofy/`](../todofy/)，是独立的 webhook 消费者，单独检查和发布。

当前来源、部署和业务验收边界见[验收记录](docs/verification-native.md)。日常使用不需要重做旧上线测试清单，
转发或恢复变更仍按运行手册单独验收。

账户的 Workers Paid 订阅（$5/月）由所有应用共享；Mail Hero 的目标是不增加额外费用，把用量留在账户含量和 R2 免费额度内，**这不是 Cloudflare 的硬账单上限**。R2 仍须单独开通订阅，超额会计费；含量和免费额度由账户内所有项目共享。具体限额、容量预警和停止条件在设置说明中列出。

本地模拟、账户部署、真实来源转发和灾难恢复是不同验收阶段。测试使用合成邮件；不能把成功构建或一次健康检查描述成邮件链路已经上线。

## 仓库结构

- `worker/src/`：收信、解析、持久调度、webhook 与管理 API。
- `assistant/`：助理只读工具声明与说明（`mail_archive_search`、`mail_archive_read`）。
- `migrations/`、`worker/test/`：D1 schema 与原生运行环境测试。
- `web/`：React UI；构建资源输出到 `web/dist/`。
- `deploy/`：账户辅助、发布校验与备份恢复工具；工作流在单仓库根目录的 `.github/workflows/`。
- `docs/`：接入、部署和恢复说明。通用事件合同在单仓库根目录的 [`contracts/mail-received-v1/`](../contracts/mail-received-v1/)。

运维面：Worker 另外导出命名入口 `Ops`（[ops-v1](../contracts/ops-v1/README.md)），供同一账户内的 Home 通过 service binding 读取健康状态、设置降载 guard、发起并查询端到端金丝雀，并按操作目录（`op_catalog`）发起和查询立即备份、失败投递重试和定时暂停投递；没有新增公开路由，默认 `fetch`/`email` 行为不变。细节见 [worker/README.md](worker/README.md#ops-entrypoint-contractsops-v1) 与[设置说明 §2.3](docs/cloudflare-setup.md#23-运维入口ops-v1)。

拿到钥匙的程序经[程序入口](../api/README.md)走同一套 owner API（命名入口 `MailHeroUiApi`，没有公网地址），也能下载原件和附件；页面能做的都能做，只有新建、修改 Webhook 目标和更换凭据留在页面上。助理经 Personal MCP 通过同一入口的只读绑定（`access = "read"`）搜索归档邮件并读取截断纯文本摘要（`GetMessageExcerpt`，不含 HTML 与原始邮件头）。

消费者合同仍是 [mail.received.v1](../contracts/mail-received-v1/mail-received-v1.md)；开发协作和验收边界见 [AGENTS.md](AGENTS.md)。
