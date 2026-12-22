# Newsletter

把每天值得了解的事，整理成一封中文简报。

源码现位于 Todofy monorepo 的 `newsletter/`，仍作为独立 VPS 服务和
`ghcr.io/ziyixi/todofy-newsletter` 镜像发布。原部署与数据不会因入仓自动切换；
来源与迁移边界见 [入仓记录](docs/import-source.md)，发布前使用
[持久排空合同](docs/deployment-drain.md)。

Newsletter 是一个可自托管的私人日报服务。它按你设定的方向搜集资料，筛选选题、阅读来源、核对信息，再写成带背景解释和参考链接的邮件。重点是讲清楚**发生了什么、与过去有什么不同、为什么值得关注**，让你不用逐篇点开原文，也能有所收获。

## 它能做什么

- 关注世界大事、产业变化和科技进展，也保留有价值的 AI/ML 及跨学科研究。默认以新闻为主，最多 11 条，每条一段话，其中研究类最多 2 条；不为凑数填满版面。
- 每期先读一遍登记的公开订阅源（arXiv、期刊、机构博客等），把新条目作为线索按方向交给搜集模型；线索只是起点，模型仍要自己搜索和打开原文（唯一例外：原文打不开时，多家头条同报的事件可以凭冻结的订阅源摘要写一段注明出处的观察短讯，见[内容配置](docs/content-config.md#研究员订阅源)）。
- 每条新闻用一段话讲清楚；数字关系画出来更快懂时，在那条新闻下面配一张小图。参考链接留给想继续阅读的人。
- 把候选材料和每日简报异步复制到两个 Notion 数据库，方便之后查阅；记录以 Newsletter 自己的 SQLite 为准，Notion 只是副本。
- 同样的材料和简报再复制一份到 owner 的笔记应用（[思源笔记副本](docs/notion.md#思源笔记副本)），同为单向副本；也可以只留笔记副本、停写 Notion（[只留日志](docs/notion.md#只留日志不写-notion)）。
- 自带只读[控制台](docs/console.md)：完整期刊正文、运行与失败、来源、模型调用、投递、配置版本和 Notion 备份状态。
- 可接入 Todofy，按日期挑出当天该提醒的事（邮件和带时间的任务，[规则](docs/workflow.md#当天的提醒)）；同一凭据经 Todofy 把已投递期刊的标题交给 owner 的助手，并在选题前读回 owner 通过助手留下的选题反馈（[工作流](docs/workflow.md#读者反馈与标题)）。
- 通过配置调整关注方向、内容配比和邮件模板，不必每次都重新构建镜像。

基本流程：

```text
外部触发 → 搜集与选题 → 调查与审校 → 生成简报和预览 → 邮件投递
```

搜集和审校通过统一 Model Router 调用配置的模型。模型仍可能漏掉重要信息或理解有误，来源检查和自动测试不能保证每篇内容都正确。

## 先看看效果

需要 Git、Make 和 **uv 0.14.0**。Linux 还需安装中文字体，例如 Debian/Ubuntu 的 `fonts-noto-cjk`；macOS 可使用系统中文字体，也可通过 `NEWSLETTER_CHART_FONT` 指定字体文件。

在终端运行：

```sh
git clone https://github.com/ziyixi/todofy.git
cd todofy/newsletter
make setup
make demo
```

`make setup` 按仓库根 `uv.lock` 安装 Python 3.14.11 环境和 Newsletter 依赖；虚拟环境共用于根 `.venv/`。演示完成后，打开终端给出的 `preview.html` 路径即可查看样张；文件保存在 `.artifacts/` 下。

**演示使用示例材料，不需要密钥，也不会调用模型、写 Notion 或发送邮件。** 生成的 `.eml` 只是本地邮件文件。

## 部署自己的日报服务

本 monorepo 的生产部署使用独立 Newsletter 镜像与 k3s，由 GitHub Actions 经 Platform daemon 发布。
从[个人云重建指南](../docs/rebuild.md)和[一次性 VPS bootstrap](../tools/vps-bootstrap/README.md)开始；
发布排空见[部署合同](docs/deployment-drain.md)。旧 self-host-on-vultr Compose 路径只作为迁移历史，
本目录的 `compose.yaml` 仅供本地演示。

首次部署需要准备：

| 项目 | 用途 |
| --- | --- |
| Model Router 地址和 Newsletter 专用 token | 搜集、写作和审校；提供方账号由 Router 执行层管理 |
| Notion 集成授权和两个数据库 | 分别保存材料、简报档案 |
| Resend key、发件地址和收件地址 | 投递邮件 |
| 两个独立的服务 token | 一个用于启动采编，另一个用于批准发送 |
| Todofy 地址和凭据（可选） | 获取个人事件；不需要向 Newsletter 提供 Todoist token |

配置项见 [.env.example](.env.example)，账号准备和首次联调见 [接入指南](docs/live-acceptance.md)，Notion 建库步骤见 [Notion 配置](docs/notion.md)。应用不会自动加载 `.env`，应由部署工具传入环境变量；密钥、登录目录和真实数据请放在 Git 仓库及云同步目录之外。

首次接入时，先生成一期并查看预览，确认收件地址和内容后再启用自动发送。**升级已有服务时保留原数据库**，不要按首次部署步骤换成空库。

### 手动触发或接入其他定时器

在配置好服务地址和 token 的调用端运行：

```sh
# 生成一期并等待完成，不发邮件
newsletter-trigger --wait --timeout 7200

# 生成一期，完成后发送；需要额外的 send token
newsletter-trigger --send --timeout 7200
```

调用端需要 `NEWSLETTER_SERVICE_URL`、`NEWSLETTER_EDITOR_TOKEN`；发送时还需 `NEWSLETTER_SEND_TOKEN`。这些值从进程环境读取，不要写入命令参数。`make setup` 后，本地可用 `uv run --locked newsletter-trigger` 代替上面的命令名。

也可以通过 HTTP 接入。采编和发送是两个独立操作，`POST /v1/runs` 本身不会发信。完整请求示例及权限见 [接口说明](docs/collection-service.md)。

服务自身没有定时任务。现有部署由外部定时器在每日 **06:00（America/Los_Angeles）** 启动，采编预算两小时，调用端最多等待 2.5 小时，为 09:30 前到达留出余量；当天没有产出刊期时，之后每个整点自动重新跑，到 20:00 为止（[调度](docs/workflow.md)）。外部服务或邮件系统的延迟仍可能影响实际时间。

## 调整内容

日常编辑集中在 [content-config/](content-config/)，无需改 Python：

| 想调整什么 | 修改哪里 |
| --- | --- |
| 关注哪些领域、从哪些信源开始找 | `discovery/` |
| 每期自动读取哪些公开订阅源作为线索 | `researcher.yaml` |
| 用哪个模型、各工序的推理档位 | `models.yaml` |
| 选题数量、论文比例、深读数量 | `editorial.yaml` |
| 写作要求和读者偏好 | `policy/` |
| 搜集、筛选的提示词 | `prompts/` |
| 邮件排版 | `templates/edition.html.j2` |
| 处理步骤、依赖和时间预算 | `workflow.yaml` |

上表路径均相对于 `content-config/`。只改这个目录的提交合入 `main` 后，GitHub 立即校验并发布配置，不等完整 CI，也不重建镜像。已部署的同步器每 2 分钟从公开仓库读一次，不需要 GitHub 密钥。通过检查的配置只影响下一次新运行，不会改写已有简报；更新失败时继续使用上一版。详见 [配置更新与回退](docs/content-config.md)。

## 开发与维护

项目采用 Python、FastAPI 和 SQLite，使用 uv 管理依赖。SQLite 保存完整运行记录和发送账本，Notion 是便于阅读的副本，不会把手工修改同步回服务。
Newsletter 只使用共享的 `modelrouter.inference.v1` Python 客户端，不安装模型 SDK，也不挂载登录目录。找题、选题、审校、写稿及其修订都用 Codex 订阅的 `gpt-6.2-sol`（owner 2026-12-12；生产值在 [models.yaml](content-config/models.yaml)，没有它时用 `settings.DEFAULT_MODEL` 与 `settings.DEFAULT_WRITING_MODEL`，本地可用 `NEWSLETTER_MODEL`、`NEWSLETTER_WRITING_MODEL` 覆盖），由 VPS 上的 Codex 网关用既有 ChatGPT 登录执行，不用 API key；两者都冻结进运行快照，早先的快照没有写稿模型时全程用同一个模型。同一文件按工作设 effort（只限 low/medium/high，同样冻结进快照；本地用 `NEWSLETTER_EFFORTS`，`purpose=effort` 逗号分隔）：找题用 `low`，选题、写稿、审校及其修订用 `medium`（2026-12-12 首次 Sol 6.2 运行里 `high` 的写稿常超过5分钟、最长14分钟不回，同一输入 `medium` 约1分钟）；没列出的工作不传 effort，由 Router 选默认值（Codex 保持模型自身默认 `low`，Claude 短会话为 `medium`）。一次采编调用可在同一短会话内纠正一轮格式或补查来源，合计最多两轮，使用 Router 返回的实际网页观察和逐次用量。`NEWSLETTER_BATCH=true`（只对 Claude 模型有效；2026-12-12 起 k3s 为 `false`）让这些会话走 Router 的 batch context：请求、搜索和抓取不变，token 半价，每轮提交后每20秒查一次结果；一轮排队超过 `NEWSLETTER_BATCH_PATIENCE_SECONDS`（默认2700）、运行到截止前2400秒、发布开始排空或连续3次查询失败时，关掉该会话并以普通流式会话重跑这次调用；单次查询失败只等下一次查询，调用方本身被拒（认证、权限、额度、参数）才直接失败。所以排队或丢一次查询只多花时间，不丢稿也不卡发布。batch 模式下同一 map 节点的条目一起提交（最多12个并行），节点不再按单次时限截断，由运行预算兜底。历史运行保留冻结输入，既有业务开关和发送账本保持原样。

```sh
make check    # Bazel完整检查：Ruff、mypy、结构、测试和离线安装包smoke
make format   # 格式化 Python 代码
make smoke    # 本地 HTTP 全流程测试，模拟外部服务，不发真实邮件
make build    # 构建固定源码身份的Linux OCI镜像归档
```

CI 的完整检查在仓库根运行 `bazel test //newsletter:check`。发布产物由 `bazel build //newsletter --platforms=//tools/bazel/images:linux_amd64 --embed_label=<full-commit-sha>` 构建，Dockerfile 已由声明的 OCI 分层目标替代。本地 Compose 使用预先加载的 `todofy-newsletter:bazel` 镜像。

代码在 `src/newsletter/`，测试及基准材料在 `tests/`，可重复使用的验证工具在 `scripts/`。业务消息继续使用公共 [protos 仓库](https://github.com/ziyixi/protos) 的 Python wheel；模型调用使用仓库根 proto 的共享客户端，Newsletter 不生成 IDL。

- [开发指南](docs/development.md)：代码分工、检查规则和扩展方法。
- [工作流说明](docs/workflow.md)：采编、保存进度、失败处理和 token 统计。
- [内容评测](docs/evaluation.md)：比较选题和写作质量，不把测试通过当成内容好。
- [维护指南](docs/maintenance.md)：停机维护、备份、升级和回退。
- [发布排空](docs/deployment-drain.md)：关闭接单、保留队列、冻结与显式恢复。

维护命令与服务共用目录锁。发送结果不明时，应先核对记录，不能换请求键或删除账本来重发。
