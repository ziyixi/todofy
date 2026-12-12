# Personal Cloud · 个人云

我日常使用的一组应用，用来规划工作、整理邮件、保存浏览记录和跟进信息。
应用、接口和基础设施放在同一个仓库中维护。

[English](README.en.md) · [文档](docs/README.md) · [部署与重建](docs/rebuild.md)

## 日常使用

| 应用 | 用来做什么 |
| --- | --- |
| [Tasks](tasks/README.md) | 把 Goals 关联到任务，用 Plan 安排本周工作、Focus 执行与计时、GTD 回顾完成和耗时。 |
| 邮件 | [Mail Hero](mail-hero/README.md) 收件，[Mailsort](mailsort/README.md) 按优先级分拣 Gmail，[Todofy](todofy/README.md) 生成摘要。邮件在 Tasks 的 Mail 中查看，由我决定是否收进 Inbox 创建任务。 |
| [Recall](recall/README.md) | 保存浏览活动、网页文字和截图，按时间线或全文搜索找回；旧内容归档到 Dropbox 后仍可读取。 |
| [Watch](watch/README.md) | 监视网页变化，保存正文和截图证据，供自己或代理继续判断、跟进。 |
| [Newsletter](newsletter/README.md) | 搜集和审校公开资料，生成并发送每日简报；在[控制台](newsletter-console/README.md)查看刊期和运行记录。 |
| 网站与链接 | 从 Notion 发布[个人网站](website/README.md)，用 [Links](links/README.md) 管理短链接。 |

## 代理与监控

- [Personal MCP](personal-mcp/README.md) 让 Claude（含每日晨报 Duet）和 ChatGPT 的 Dots 使用 Tasks、Mail、Recall、Watch 和笔记，通过工作记录继续跟进；Duet 还经它的运维连接查看和处理 Home 的运维事项。
- [Home](dashboard/README.md) 查看服务、用量和异常；[Fleet](fleet/README.md) 查看 VPS、后台服务和实际发布状态。

## 如何运行

日常应用托管在 Cloudflare。VPS 的 k3s 运行 Newsletter、[Codex Gateway](codex-gateway/README.md) 和[部署服务](platform/README.md)。
[Model Router](model-router/README.md) 为应用提供统一的模型调用、请求记录和用量统计。
[Storage](storage/README.md) 通过独立的 Dropbox 应用目录保存应用文件，提供按应用隔离的 HTTP 读写接口。

应用各自管理数据和发布，共享接口与必要的基础代码。[Bazel](docs/bazel.md) 固定工具链并按依赖构建、检查；
GitHub Actions 发布受影响的服务，Home 和 Fleet 核对实际运行状态。

服务边界见[架构](docs/architecture.md)，完整开发入口见[服务目录](docs/service-catalog.md)。

## 全部应用

每个应用的名称、说明和运行位置由 `tools/service-catalog/catalog.py` 按各自的 `app.toml` 生成（名称和说明即 Home 上的卡片）：

<!-- BEGIN service-catalog app-table -->
| 应用 | 名称 | 说明 | 运行在 |
| --- | --- | --- | --- |
| [codex-gateway](codex-gateway/README.md) | Codex 推理 | VPS Codex 结构化推理服务 | VPS（k3s） |
| [dashboard](dashboard/README.md) | 个人控制台 | 本页面：巡检、用量、金丝雀与摘要 | Cloudflare |
| [fleet](fleet/README.md) | 服务器 | k3s、系统 daemon 与后台服务状态 | Cloudflare |
| [links](links/README.md) | 短链接 | s.ziyixi.science 短链接与启动器 | Cloudflare |
| [mail-hero](mail-hero/README.md) | 邮件 › 收件 | 固定地址收件、归档与 webhook 投递 | Cloudflare |
| [mailsort](mailsort/README.md) | 邮件 › 分拣 | Gmail 按阅读时效分级与归档 | Cloudflare |
| [model-router](model-router/README.md) | 模型路由 | 模型调用、请求记录与试运行 | Cloudflare |
| [newsletter](newsletter/README.md) | Newsletter 引擎 | 每日中文简报引擎：采编与投递；Notion 为异步备份 | VPS（k3s） |
| [newsletter-console](newsletter-console/README.md) | 每日简报 | 期刊正文、运行、来源、模型调用与 Notion 备份 | Cloudflare |
| [personal-mcp](personal-mcp/README.md) | 个人 MCP | ChatGPT 私有工具与事件订阅 | Cloudflare |
| [platform](platform/README.md) | 平台运行时 | k3s 发布与运行状态 API；由 Fleet 展示状态 | VPS（k3s） |
| [recall](recall/README.md) | 浏览记录 | 浏览时间线、读过内容的全文搜索与 Dropbox 归档 | Cloudflare |
| [storage](storage/README.md) | 存储 | 应用文件与 Dropbox 连接 | Cloudflare |
| [tasks](tasks/README.md) | 任务 | 个人任务与规划 | Cloudflare |
| [todofy](todofy/README.md) | 邮件 › 摘要 | 邮件摘要与每日报告 | Cloudflare |
| [ui](ui/README.md) | 组件库 | 统一的设计语言：令牌、组件和用法示例 | Cloudflare |
| [watch](watch/README.md) | 网页监视 | 网页、订阅与接口的变化收件箱 | Cloudflare |
| [website](website/README.md) | 个人网站 | ziyixi.science，内容来自 Notion | Cloudflare |
<!-- END service-catalog app-table -->

## 开发

先读 [HANDOFF](HANDOFF.md) 与相关的 `handoff/` 文件、[协作规则](AGENTS.md) 和目标应用的 README；工具安装见[开发环境](docs/dependencies.md)。

```sh
bazel build //tasks
bazel test //tasks:check
```

其他应用同样使用 `//应用名` 和 `//应用名:check` 作为构建、检查入口。
发布流程见 [CI/CD](docs/ci-cd.md)，其余说明从[文档导航](docs/README.md)查找。
