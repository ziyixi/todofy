# Mail Hero

Mail Hero 是个人使用的邮件收件箱和通用 webhook 服务，完全运行在 **Cloudflare Workers + D1 + 私有 R2 + SQLite Durable Object Alarm** 上：账户是 owner 授权的 Workers Paid，Mail Hero 仍按 Workers Free 级的轻量预算运行。React UI 由同一 Worker 托管，登录使用 Cloudflare Access。每天约 50–100 封邮件、一个固定收信地址，Todofy 是独立的可选消费者。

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

原件先保存，解析和投递随后进行。普通 Email Worker 保持短小，仍按 Workers Free 普通 handler 的 10ms CPU 预算设计；MIME 解析由 Durable Object Alarm 执行，不在请求内解析整封邮件。原件、解析正文、附件和冻结事件放在 R2，D1 保存查询字段、状态和去重记录。重试沿用同一事件 ID，消费者需要自行持久接管和去重。

首次初始化时仅归档且强制暂停自动投递，不自动删除邮件。唯一收信地址通过 Worker 的 `RECEIVE_ADDRESS` 配置；没有地址管理平台，也不需要原邮箱密码。UI 是「邮件」套件里的来信与投递两页：来信左边按 Mailsort 的分级分组，每封配 Todofy 的一句话，右边是打开的那封信；投递是一张按目标、按时段的统计图，点开一格看那段时间的尝试。正文、附件、解析状态、目标配置、重试和删除都在这两页里。消费者接入与转发验收见 [Mail Hero → Todofy](docs/todofy-integration.md)。

## Build and check

```sh
bazel test //mail-hero:check
bazel build //mail-hero
```

构建/检查脚本使用相同的 Bazel 依赖；交互式开发保持本地绑定。工具安装见[根依赖指南](../docs/dependencies.md)。

## 开发与部署

需要 Node.js 26 与仓库根目录固定的 pnpm。生产配置是提交的 [`wrangler.toml`](wrangler.toml)（顶层即生产）；个人值与运维开关不提交，由 Deploy 工作流发布时经 `deploy/deploy-vars.mjs` 注入。本地开发只用本地绑定，把 [`.dev.vars.example`](.dev.vars.example) 复制为 `.dev.vars`。

实际账户准备、D1/R2 创建、Access、唯一 Email Routing 规则、Wrangler 命令、验收和备份恢复步骤见 [Cloudflare 设置说明](docs/cloudflare-setup.md)。原生模块与配置合同见 [cloudflare/README.md](cloudflare/README.md)。

正式发布使用单仓库根目录的 [GitHub Actions CI/CD](docs/ci-cd.md)：`main` 上 `mail-hero/` 或共享鉴权包 [`packages/edge-auth/`](../packages/edge-auth/) 有改动且 `CI gate` 通过后发布原生 Worker 和网页。应用无需自建服务器；[原生备份](docs/native-backup.md)复用 Cloudflare DO/R2 执行；[离线恢复工具](deploy/backup/README.md)保留旧格式兼容，不依赖 VPS。Todofy 位于同一仓库的 [`todofy/`](../todofy/)，是独立的 webhook 消费者，单独检查和发布。

当前来源、部署和业务验收边界见[验收记录](docs/verification-native.md)。日常使用不需要重做旧上线测试清单，
转发或恢复变更仍按运行手册单独验收。

账户的 Workers Paid 订阅（$5/月）由所有应用共享；Mail Hero 的目标是不增加额外费用，把用量留在账户含量和 R2 免费额度内，**这不是 Cloudflare 的硬账单上限**。R2 仍须单独开通订阅，超额会计费；含量和免费额度由账户内所有项目共享。具体限额、容量预警和停止条件在设置说明中列出。

本地模拟、账户部署、真实来源转发和灾难恢复是不同验收阶段。测试使用合成邮件；不能把成功构建或一次健康检查描述成邮件链路已经上线。

## 仓库结构

- `cloudflare/src/native/`：收信、解析、持久调度、webhook 与管理 API。
- `cloudflare/migrations/`、`cloudflare/test/`：D1 schema 与原生运行环境测试。
- `web/`：React UI；构建资源输出到 `uiassets/dist/`。
- `deploy/`：账户辅助、发布校验与备份恢复工具；工作流在单仓库根目录的 `.github/workflows/`。
- `docs/`：接入、部署和恢复说明。通用事件合同在单仓库根目录的 [`contracts/mail-received-v1/`](../contracts/mail-received-v1/)。

以下命令都在 `mail-hero/` 目录运行。

运维面：Worker 另外导出命名入口 `Ops`（[ops-v1](../contracts/ops-v1/README.md)），供同一账户内的仪表盘 Worker 通过 service binding 读取健康状态、设置降载 guard、发起并查询端到端金丝雀，并按操作目录（`op_catalog`）发起和查询立即备份与失败投递重试；没有新增公开路由，默认 `fetch`/`email` 行为不变。细节见 [cloudflare/README.md](cloudflare/README.md#ops-entrypoint-contractsops-v1) 与[设置说明 §2.3](docs/cloudflare-setup.md#23-运维入口ops-v1)。

消费者合同仍是 [mail.received.v1](../contracts/mail-received-v1/mail-received-v1.md)；开发协作和验收边界见 [AGENTS.md](AGENTS.md)。
