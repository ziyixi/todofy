# Newsletter 开发边界

遵循根 AGENTS.md。此目录为独立 VPS 引擎，不迁入 Worker/DO，不读其它应用数据库，
不改现有 Python DAG、模型或发送账本来配合发布。SQLite 是权威运行状态，Notion
是异步副本。原料、模型输出、URL 与供应商响应均为不可信内容。

镜像固定 `ghcr.io/ziyixi/todofy-newsletter`，由仓库根的 Bazel 目标 `//newsletter` 生成 OCI 镜像。
构建显式依赖本应用源码、共享 Python 包、根锁文件和 `config/` 的两份公开身份文件（控制台 Access 策略）。Python 3.14.11、依赖版本与 lock 统一在
仓库根；成员保持各自依赖职责。CI 位于根 `.github/workflows/`，不添加此目录下的嵌套 Actions。引擎接口保留锁定的外部
`ziyixi-protos==0.1.0.dev7` 依赖；共享 proto 迁移须另行设计，不顺带替换。owner 只读接口 `newsletter.ui.v1` 使用根 proto
生成的 Python 代码（[控制台](docs/console.md)）。

保持 service.lock 单一 owner、稳定 run/request/provider key、冻结输入、unknown
不自动重放。部署使用 [持久排空合同](docs/deployment-drain.md)：新业务 admission
与活动登记原子核对 gate；freeze 需同时核对活动与实际 submitting 账本。
取消的本机活动在旧进程存活期间不能伪装为已经结束；restart recovery 只在独占锁下。
内部部署 JSON 接口只用既有 send 机器身份，不扩展跨应用 RPC；只多两条 Notion 运维路由
（[Notion](docs/notion.md#运维通道的两个操作)）：部署守护进程以独立的 ops 机器身份调用，只回读核对和
强制重试 Notion 副本写入，不发送、不重放投递、不碰 packet 与 workflow attempt，投递相关的未知状态永不自动处理；
Home 只在待核对记录全是 Notion 写入时提供这两个操作，强制重试另需 owner 批准。
唯一的 owner 例外是[控制台](docs/console.md)的只读监听：
独立端口、只读 SQLite 快照、只认控制台 Access 应用的 owner 断言，不写、不运行、不发送、不重试，也不取锁或登记部署活动。

不读取/提交私有 env、登录缓存、生产内容与备份；不调用真实模型/Notion/发信来
代替测试。测试默认禁止网络，使用合成 fixture；记录检查与生产验收的区别。
不得把 secret、个人生成内容或生产路径放日志/报告。依赖、源码和运行状态不混用。

怎么运行、什么时候运行、依赖谁和各等多久都写在 `app.toml`（[服务框架](../docs/service-kit.md#releasing-to-the-vps)），
`platform/k3s/newsletter/` 由它生成，不手改。

完整检查在仓库根运行 `bazel test //newsletter:check`，包括 Ruff、mypy、结构检查、合成 HTTP/客户端 smoke、离线安装包验收，
以及依赖不回话、出错或进程被杀时的[故障测试](docs/development.md#验证与目录卫生)。
本目录 Makefile 的检查、构建、格式化和 smoke 命令都是同一 Bazel 入口的薄别名；`make setup` 和本地服务 CLI 仍可用 uv。
容器验收用 `scripts/smoke_image.py`，不手工在 VPS 构建。来源记录见
[import-source.md](docs/import-source.md)。
