# Bootstrap 与漂移恢复验收

本页写重建与恢复的哪些部分已经验过、怎样验、还差什么，不是当前资源数量或运行状态的快照。操作步骤见
[重建手册](rebuild.md)，最新发布以 main 的 `CI gate` 与同 SHA reconcile 为准（见 [CI/CD](ci-cd.md)），进行中的验收见 [HANDOFF](../HANDOFF.md)。

| 范围 | 证据 | 状态 |
| --- | --- | --- |
| 换账户/域名/仓库 | cloud-config 测试；当前生成与 Wrangler/ID 文件等价 | 本地通过 |
| 真实 Cloudflare | 每日对账核对全部 Worker 的资源、变量、路由及版本；服务 props 在 provider 读回省略时无法核实 | 持续核对可读字段 |
| 首建/采用/重复/中断 | bootstrap 与 infra 测试；实际采用 5 个已有对象，后续重复运行无变更 | 合成检查及现环境采用通过；空环境留待后续 |
| 隔离漂移 | 实际 Cloudflare 的 cron 与 binding 漂移和恢复（范围见下文） | 实际验收通过 |
| 隔离 DNS 漂移 | 固定 provider 合成 plan 与分类器通过；物理 fixture 的只读准备检查返回 403，未创建记录 | 真实 DNS 恢复待验；生产 DNS 检查已通过 |
| 固定节点地址与 DNS | 单元/上游 DNS 文件/K3s 配置/防火墙渲染、迁移与恢复流程、CoreDNS 替换、冲突与回退的合成测试；全新主机上的安装由干净 VPS 演练覆盖 | 本地检查与演练通过；旧主机迁移只有合成测试 |
| 新账户首次计划 | 每日对账在从不写入的 state 键上从空状态计划同一份 HCL（`fresh_drill.py`），只接受全部 create | 持续演练；不查重名、不应用 |
| 新账户从代码重建（离线） | GitHub runner 把本提交改写为合成账户：示例私有输入经 `prepare`/`check`、bootstrap HCL 从空状态本地计划（只许 create）、导出“已应用”的 ID 与生成配置、安装器读取 VPS 私有文件，再按 CI 的分组在并行 job 里跑输入变了的全部测试（各分组的并集必须等于查出的全部测试，每个 job 核对改写的摘要）；旧账户 ID 不得留在生成范围外，也不得删掉任何跟踪文件（[新账户演练](../.github/workflows/account-drill.yml)） | 持续演练（main 上重建路径变更时、每周；分支推送不跑，可手动触发）；main 上失败在 Home 告警；不连 Cloudflare、不应用 |
| 干净 VPS 安装与恢复 | GitHub 全新 Ubuntu 24.04 runner 用本提交的 bundle 与镜像运行安装器，从合成备份恢复 Newsletter，核对准入策略、Flux 和每个 VPS 服务，再装一次确认无变更；另一台 runner 验证 K3s 升级 Job（证明了什么、用了哪些替身见[干净主机演练](../tools/vps-bootstrap/drill/README.md)） | 持续演练（改安装路径或 VPS 服务的分支合并前必须通过，main 上同样路径变更时、每周）；main 上失败在 Home 告警 |
| 应用用自己的恢复代码恢复 | Home、Personal MCP、Storage、Mailsort、Watch 每月把最新完整备份用各自的恢复代码恢复进同类的临时 Durable Object（`restore-drill-own`）：逐份核对 SHA-256 与行数、逐行读回、逐表核对行数后清空（backup-kit `drill.ts`）；Mailsort、Watch 用各自恢复代码的演练模式（Watch 只读回证据副本的 SHA-256，不写证据桶）；Model Router 每周演练自己的请求记录，Recall 每月从归档读回；Storage 另每月把它保存的各应用第二副本载入临时库核对 | 持续演练；失败或太久没有通过的演练（35 天，Model Router 7 天）在 Home 告警 |
| vault 与在用凭据一致 | 各应用的 Ops 状态报告 app.toml 列入 vault 的凭据指纹（只有指纹，不含值；名单由 `catalog.py` 生成，漏报即检查失败），Home 每次检查与 vault 自己的指纹比对（`vault_copy_stale`、`vault_copy_unchecked`）；指纹函数的合成用例由两端共同核对 | 持续核对；Website 按其共享代码边界不报告 |
| 真实空账户、真实新 VPS | 独立环境端到端演练（真实隧道、Storage 与个人数据） | 留待后续 |
| 全部历史数据跨账户恢复 | 数据、密钥、冻结副作用对账 | 留待后续 |

新的验收结果写进本页与相应的 `handoff/` 文件（见 [HANDOFF](../HANDOFF.md)）。模拟测试、实际发布、个人业务和历史恢复分别记录。

## 隔离漂移的实际范围

2026-10 的 Cloudflare 测试只创建三个随机测试 Worker，关闭公开路由、workers.dev 和 preview，不带数据或 secrets。
将测试 cron 与 service binding 分别改成不同值后，真实 reader 准确报 `SCHEDULE_CHANGED` 和 `BINDING_TARGET_CHANGED`；
用固定 Wrangler 重新应用原配置后，API 读回差异为零。所有测试 Worker 按精确 ID/归属核对后删除，并验证不存在。
这证明配置检测和重新应用，不证明 cron 的实际执行传播时间或 provider 省略的 service props。
