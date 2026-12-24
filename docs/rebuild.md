# 重建个人云

日常更新：提交代码，等待 main 的 **CI and deploy** 通过（它只检查、构建并发布镜像）；之后 **Deploy** 发布受影响的 Workers 与网站，
并发布各 VPS 服务的版本（清单与 CI 镜像的 digest），由集群里的 [Flux](../platform/flux/README.md) 取走并应用。
检查或修复运行偏差：在 Actions 打开 **Personal cloud reconcile**，选择 `check` 或 `repair`。

首次部署需要修改 [cloud.toml](../config/cloud.toml)，填写仓库外的一个私有 JSON，运行 bootstrap，再做一次 VPS 主机初始化。
资源 ID 自动写入 [resources.toml](../config/resources.toml)。账户启用、OAuth 注册和应用登录需要 owner 完成。
发布顺序和各应用的数据清单见 [重建计划](#rebuild-plan)，历史恢复见 [恢复边界](#data-recovery)，实际验收见 [实施记录](rebuild-verification.md)。

## 1. 准备账户

准备 GitHub 仓库、Cloudflare 域名和 Ubuntu 24.04 amd64 VPS。启用 Workers Paid、R2、Zero Trust。
在专用 `inbox.<域名>` 子域启用 Email Routing，保留根域现有邮箱配置。
注册 GitHub OAuth app，回调使用目标 Access team 的 `/cdn-cgi/access/callback`；给 Notion integration 授予网站内容集合访问权限。

本机运行 `gh auth login`，通过正常 Cloudflare API token 创建流程保存 token 到仓库外的 mode 600 文件。
权限见 [bootstrap 凭据清单](../tools/cloud-bootstrap/README.md)。VPS 不接收此管理 token。
准备固定 Bazel（或 Bazelisk）、Node 26、uv，以及 [infra 固定版本](../infra/versions.tf)的 OpenTofu。

模型凭据只配置在 `model-router`，每个供应商共用一枚 key。不要把它们放入 bootstrap JSON、GitHub 或 VPS。
Router 首次上传后，按 owner 连接流程配置 `ANTHROPIC_API_KEY`、`GEMINI_API_KEY`、`OPENAI_API_KEY`。
供应商消费限制与 Router 已知用量估算分别核对，不把估价停止线当账单硬上限。Gmail 授权仍归 Mailsort。
首次上传后，连接检查会在凭据不全时失败并阻止下游发布；owner 配好后重跑同一 SHA。执行器 Access 连接和 Newsletter 独立口令见
[Model Router 部署说明](../model-router/docs/deployment.md)。

成功结果：账户已启用、`gh auth status` 正常、目标域名可用。登录或账户启用失败，先完成对应网页步骤。

## 2. 填两份配置

在独立分支修改 `config/cloud.toml`：域名、GitHub 仓库、Access team、workers.dev 子域和 VPS 公开身份。
全新 VPS 的 `expected_daemons` 使用 `k3s`、`ssh`；沿用旧 SSH Tunnel 的节点才加入 `cloudflared`。

全新账户的 `config/resources.toml` 先只填写目标 `account_id`、`zone_id` 和空清单：

```toml
version = 1
account_id = "<目标账户 ID>"
zone_id = "<目标域 ID>"
[access_audiences]
[d1_databases]
[durable_objects]
```

将 [私有输入示例](../tools/cloud-bootstrap/example.private.json)复制到仓库外，设为 mode 600，填写 owner、收信地址、OAuth 和外部服务凭据。
保留已有环境时用 `adopt` 模式、现有清单、原 state passphrase 和原应用密钥。旧数据不能用 `fresh` 生成的新密钥解密。
要在新账户里恢复旧备份，先在 owner 的电脑上用私有仓库的保管库工具把原密钥加进私有输入，再把它写出的新文件交给下面的 `prepare`：
`python3 private/ci/vault.py bootstrap-input --in <填好的私有输入> --out <新文件>`。它只输出名字，并列出保管库里缺的和还没填的。

后文在仓库根目录运行。路径改成自己的值：

```sh
uv python install
cloud_python="$(uv python find "$(cat .python-version)")"
cloud_private="$HOME/.config/todofy-cloud/bootstrap.json"
cloud_repo="<owner>/<repository>"
```

换了 GitHub 仓库或域名时，VPS 清单里的仓库名和 Storage 地址也要变：Flux 只应用自己仓库的 `main` 签过名的版本。有 `[deployment]`
的应用由第 3 步的生成器改好（`generate.py` 写 `app.toml` 的 `image`，`catalog.py` 写清单）；手改的只有 `newsletter/app.toml` 里的
`NEWSLETTER_CONFIG_REPOSITORY`（在第 3 步之前）和平台自己的清单（`platform/flux/releases/releases.yaml` 与 `platform/k3s/platform/`）。
`//platform/tests/flux:test_flux` 会列出还没改的文件。

首次准备新文件：

```sh
"$cloud_python" tools/cloud-bootstrap/bootstrap.py prepare \
  --mode fresh --private-file "$cloud_private" \
  --output "$HOME/.config/todofy-cloud/prepared.json"
cloud_private="$HOME/.config/todofy-cloud/prepared.json"
"$cloud_python" tools/cloud-bootstrap/bootstrap.py check --mode fresh --private-file "$cloud_private"
```

成功结果：`input_ready`。如果输出 `missing`，补列出的凭据，再运行 `check`；重复运行保留已生成密钥。
还留着示例里 `<…>` 的字段以 `PRIVATE_INPUT_UNFILLED` 停下并列出名字，不会当成真值写出去。

## 3. 创建或采用 Cloudflare 资源

```sh
"$cloud_python" tools/cloud-bootstrap/bootstrap.py cloud --mode fresh --private-file "$cloud_private"
"$cloud_python" tools/cloud-config/generate.py
"$cloud_python" tools/service-catalog/catalog.py
"$cloud_python" tools/service-catalog/inventory.py --generate
"$cloud_python" .github/scripts/drift_desired.py
"$cloud_python" tools/cloud-bootstrap/bootstrap.py secrets --mode fresh \
  --private-file "$cloud_private" --output "$HOME/.config/todofy-cloud/vps.json"
```

成功结果：`cloud_in_sync`、`production_secrets_stored`。D1、R2、Access、专用 Tunnel、DNS 和 ID/AUD 已登记，GitHub 凭据已写进 1Password 并由 Secrets sync 复制到 GitHub，VPS 私有文件已生成。`secrets` 需要本机 `op` 已登录、同步用的 GitHub token 条目已存在（`python3 tools/github-secrets/put.py token`），否则以 `GITHUB_SECRET_STORE_FAILED_SECRETS_SYNC_TOKEN_ITEM_MISSING` 停下，存好后重跑（[tools/github-secrets](../tools/github-secrets/README.md#a-fresh-account)）。
`cloud` 写入 `config/resources.toml` 后已运行前三个生成器（配置、目录与 Home 的账户清单），上面再运行一次只为确认无差异；
Home 的期望配置（`drift_desired.py`）只在这里生成。
Durable Object namespace 在首次发布前没有 ID：第 6 步 `finalize` 之前，绑定它的 Worker 在账户清单里都算待首次发布。
state 桶先于 backend 初始化。收信 Worker 尚未存在时，精确收信规则留到第 6 步。

沿用环境将 `--mode fresh` 换成 `--mode adopt`，提供示例中的精确 `adopt_ids`。
通常只运行 `plan`、`cloud`，保留 GitHub 现有 secrets；只有掌握既有共享 key 和 VPS 私有配置时才运行 `secrets`。
具体输入见 [已有账户收编](../tools/cloud-bootstrap/README.md#已有账户收编)。
中断后重跑同一私有文件和模式。错误账户、陌生同名对象或既有资源变更会停止，先处理具体差异。

## 4. 推送并构建

提交配置和生成结果，推送分支，等 **CI gate** 全部通过，再合入 main（[合并绿色分支](ci-cd.md#merging-a-green-branch)）。
首次 main 的 Website job 若提示 `bootstrap_required`，先完成下面的网站初始化，再重跑全量发布。
其余服务和安装包可独立完成；下载时以对应 job 成功为准。

Website 首次需要内容身份初始化：设置 `WEBSITE_BOOTSTRAP_APPROVAL` 为配置中的准确网站 URL，
运行 **Website release**，选择 `operation=bootstrap`，confirmation 填 `bootstrap:<网站主机名>`。
全新空内容集合可勾选 `allow_empty`，此时 confirmation 必须为 `bootstrap:<网站主机名>:allow-empty`。
首次内容要求见 [Website 发布](../website/docs/release.md)。
网站读取凭据只交给 Actions；网站同步 Worker 只需要目标仓库的 Actions 读写和 Deployments 只读令牌。
每日同步的时间写在 `website-relay/app.toml` 的 `[[jobs]]`（10:17 UTC），`website-relay/wrangler.toml` 的触发器只负责每小时看一次；无需 Notion 按钮或状态字段。
Home 的“立即同步”与每日同步共享现有发布队列，真实检查和上线状态见 [网站同步运行说明](../website-relay/README.md)。

全量运行：

```sh
gh workflow run ci.yml --ref main -R "$cloud_repo" -f app=all
gh run list --workflow ci.yml -R "$cloud_repo"
gh run watch <本次 run ID> --exit-status -R "$cloud_repo"
```

成功结果：每个 VPS 服务的镜像都已发布，run artifact 中有 `vps-bootstrap-<完整 SHA>`。
全部 Worker、网站与 VPS 服务由这次 CI 成功后的 **Deploy** 运行发布（`gh run list --workflow deploy.yml -R "$cloud_repo"`，日志每个发布一行 `DEPLOY_RELEASE`）；
Home 要等私有应用的固定版本发布后才发布，由 Private lane 或之后的 Deploy 运行完成。
`VPS_DEPLOY_ENABLED=false` 时服务器部署等待一次性安装。
静态网站是异步发布，另确认 **Website release** 成功；Deploy 的派发成功只代表已启动它。

网站或外部凭据错误在对应 job 处理，无需重建数据库。

全新仓库首次创建的四个 GHCR 镜像默认私有。在 GitHub 的 **Packages** 分别打开
`<仓库名>-newsletter`、`<仓库名>-platform`、`<仓库名>-codex-gateway` 和 `<仓库名>-kv-store`，进入 **Package settings → Change visibility → Public**。
其余 VPS 服务的镜像放在 platform 的包里（[原因](service-kit.md#releasing-to-the-vps)），不用再开。
这一步每个包只做一次；已有公开包跳过。安装器和 k3s 使用匿名拉取，不配置 registry 密钥。
公开前确认镜像只包含代码与依赖；私有文件由第 3 步单独传给 VPS。
[GitHub 的默认可见性说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#pushing-container-images)。
如安装时镜像拉取报 `unauthorized`，先检查这四个包的可见性。

## 5. 一次性安装 VPS

下载同一 run 中成功生成的固定安装包：

```sh
gh run download <同一 run ID> -R "$cloud_repo" \
  -n "vps-bootstrap-<完整 SHA>" -D "$HOME/.cache/todofy-cloud/bundle"
```

通过自己的可信管理通道将 bundle 和第 3 步的 `vps.json` 放入 VPS，私有文件保持 mode 600。
在 VPS 执行一次：

```sh
/usr/bin/python3 -E -s <bundle>/installer/install.py \
  --bundle <bundle> --credentials <vps.json> --grant-reader
```

成功结果：`complete`。K3s、Newsletter、平台服务与 Flux 已安装；Flux 还没有版本可取时先等着，不算失败。
示例 Newsletter 使用 mock 模式且禁真实发送，可先验收空服务。首次安装时要启用真实处理，先按
[Newsletter 配置](../newsletter/README.md)准备 Router URL/独立口令及发信凭据，将私有输入的 `vps.newsletter_env`
改为对应的 live/codex 设置。Codex 订阅登录属于 [Codex gateway](../codex-gateway/README.md)：用 `vps.old_paths.auth`
指定登录目录，安装器把它导入 gateway 挂载的 `newsletter-auth` 卷（沿用原名），Newsletter 不挂载它。
已安装后更改 Secret 或登录状态属于 owner 的一次维护操作，发布不会替你修改它们。
mock 服务健康不代表真实摘要通过。
启动首次发布：

```sh
gh variable set VPS_DEPLOY_ENABLED --body true -R "$cloud_repo"
gh workflow run deploy.yml --ref main -R "$cloud_repo"
```

成功结果：这次 Deploy 运行用第 4 步的镜像发布每个 VPS 服务，Flux 在几分钟内应用它们，各服务的 job 等到集群运行这个版本才变绿，
Fleet 收到新鲜观测，Home 显示相同状态。
安装包只带 Newsletter 与平台；Codex gateway、KV store 和书籍转换（`books-convert`）由这次 Deploy 第一次发布，在此之前在 Fleet 与 Home 上
显示缺失，Model Router 的发布也等 Codex gateway。KV store 的卷随安装包建好，它第一次启动时从 Storage 里自己的备份恢复。

安装器随 foundation 应用平台命名空间的[工作负载准入策略](../platform/k3s/admission/README.md#delivery)和 Flux；已经在运行的主机由
Private administration 的 `k3s-apply` 依次应用 `platform/flux/controllers` 与 `platform/flux/releases`，主机上没有任何步骤。
私有应用的命名空间建好后、第一次发布之前，再应用一次 `private/k3s/flux`：Flux 从私有仓库直接取它们的设置，有的任务等设置
送到才启动。

安装完成、镜像构建和业务处理分别核对。错误处理见 [VPS bootstrap](../tools/vps-bootstrap/README.md#recovery-boundaries)。

## 6. 登记首次 DO 身份并启用业务

```sh
"$cloud_python" tools/cloud-bootstrap/bootstrap.py finalize --mode fresh \
  --private-file "$cloud_private" --create-pr
```

成功结果：实际 namespace 已核验并登记，精确收信规则已创建，清单 PR 已启动分支检查。
清单分支通过 `CI gate` 后按[合并绿色分支](ci-cd.md#merging-a-green-branch)合入。保留环境用 `adopt`；已有 DO 身份不匹配会停止。
核对 Access、Fleet/Home、Mail Hero 后，按应用开启初始暂停开关，最后设置源邮箱转发。
真实收信、配置的任务来源写入（当前为 Tasks）、Newsletter 发送和网站内容分别验收。
Tasks 的服务与数据边界见 [设计](../tasks/docs/design.md)；恢复已有任务按[备份与恢复](../tasks/docs/backup.md)核对后再启用写入。

新环境的邮件链路准备好后，关闭 bootstrap 创建的两个暂停变量，并发布使其生效：

```sh
gh variable set MAIL_HERO_FORCE_SEND_PAUSED --body false -R "$cloud_repo"
gh variable set TODOFY_PROCESSING_PAUSED --body false -R "$cloud_repo"
gh workflow run ci.yml --ref main -R "$cloud_repo" -f app=both
```

Mailsort 的模式上限 `MAILSORT_MODE` 由 bootstrap 建为 `off`；Gmail 授权配好后把它改为 `shadow` 或 `live`，再以 `-f app=mailsort` 发布。

已有环境在变量原来的 repo/environment 范围修改；`production` 变量用 `--env production`。
仅修改 GitHub 变量不会改变已运行 Worker：这次 dispatch 成功后，Deploy 重新发布它构建过的 Worker。

## 检查与修复

```sh
gh workflow run personal-cloud-reconcile.yml --ref main -R "$cloud_repo" -f operation=check
gh workflow run personal-cloud-reconcile.yml --ref main -R "$cloud_repo" -f operation=repair
```

每日和发布后也执行检查；发布后的检查不比对 Worker（发布它的 Deploy 或 Private lane 已当场核验），全部 Worker 在每日和手动运行时比对。
`PERSONAL_CLOUD_AUTO_REPAIR=true` 开放常规自动修复，首次上线先保持 false。
各 Worker 与正常发布共用锁，锁内重新确认目标，使用最后一次核验成功的源码；无差异时跳过部署。
VPS 只检查不修复：Flux 每 10 分钟把各服务已发布的版本重新应用一次，被改动的字段和被删掉的对象由它放回。
Fleet 显示检查时间、差异和下一步，Home 提醒仍可关闭。

| 结果 | 下一步 |
| --- | --- |
| clean | 无需操作 |
| repairable | 运行 repair，等待实际状态再次核验 |
| Access/密钥/字段归属变化 | 无需操作：下一次 Deploy（每次 main 的 CI 之后和每小时）用最新通过 CI 的 main 自动应用，随后再对账；若它停下（删除、替换、移除或重建已消失的对象），核对地址表后按 expect 在 main 上运行 Infra apply |
| 数据库、桶、DO 或 PVC 身份缺失/变化 | 进入恢复，普通 repair 不创建空资源替代 |
| `D1_AHEAD_OF_SOURCE` | 一次发布已迁移 D1 但检查失败、留在新版本：repair 不放回旧代码，由 Deploy 重试或修复后的新提交向前修好 |
| VPS 服务没有就绪或版本不符 | Flux 会一直重试；仍不恢复时在 main 上修复或 revert，下一次 Deploy 发布的版本会替换它（[发布失败](../platform/flux/README.md#a-failed-release)） |
| K3s 或 Tunnel 不可达 | 见[主机或运行资源损坏](#主机或运行资源损坏) |

Infra apply 的 expect 只绑定动作计数和地址/动作指纹，不比较属性值和 SHA：重新计划后地址或动作不同会拒绝，只有值变化不会。
只在 main 仍是该摘要 `Source` 时派发；之后有新提交就重新运行 `check` 再审。
人工暂停和运维开关保留，修复不自动开启业务。

## Host recovery

### 主机地址变化

当前 bootstrap 用专用稳定节点地址和明确的集群上游 DNS，避免 DHCP 变更后控制面端点或 CoreDNS 仍使用旧值。
这不是依赖周期重启的修补。固定网络配置、冲突检查、一次性旧主机迁移与核验由
[VPS bootstrap](../tools/vps-bootstrap/README.md#fixed-node-address-and-dns)维护；不要在多个文档复制宿主实现细节。

已安装节点若仍使用旧 bootstrap，应先核对其版本并按该手册完成授权迁移。没有新鲜 API/DNS/工作负载证据时，
不能把一次命令退出或 Pod Running 当作恢复。业务数据和 PVC 保留。

### 主机或运行资源损坏

已安装的主机没有另一套恢复程序：

- **集群里的对象被删或被改：** 不用操作，Flux 下一轮放回。Flux 自己的对象丢了，用 Private administration 的 `k3s-apply` 重新应用
  `platform/flux/controllers`、`platform/flux/releases` 与 `private/k3s/flux`。
- **K3s 升级：** 由 K3s 官方升级镜像在集群里完成（[K3s](../platform/flux/README.md#k3s)），没有自动回退，坏版本由下一个补丁版替换。
- **主机没有响应：** 先在 VPS 商的控制台重启；K3s 随系统启动，服务从自己的 PVC 继续。
- **磁盘丢失或系统损坏：** 换一台全新的 Ubuntu，重做[第 5 步](#5-一次性安装-vps)。先用第 3 步的 `bootstrap.py secrets` 把 `vps.json`
  写到一个新路径：安装器只认当前的字段，旧文件会以 `CREDENTIAL_FIELDS_INVALID` 被拒绝，写回旧路径会以 `VPS_PRIVATE_OUTPUT_MISMATCH`
  停下。安装器在任何服务启动前从 Storage 里最新的每日备份恢复 Newsletter 数据库，KV store 启动时恢复自己的；Codex 登录要重新做。
  新集群有新的证书：Private administration 与私有应用的发布要先按私有仓库的步骤重新建立一次信任。

安装包随 Actions artifact 保留 30 天，过期时按[固定 bundle 生成命令](../tools/vps-bootstrap/README.md#build-the-public-bundle)重新生成。

## Rebuild plan

<!-- BEGIN rebuild-plan -->
<!-- 由 tools/service-catalog/rebuild_order.py --write 按绑定和 app.toml 的 [platform] 生成，不要手改。 -->

Cloudflare 拒绝绑定账户里还没有的 Worker。每次正常发布前，发布配方先给缺的被绑定 Worker 发一个占位
（只导出绑定用到的入口、一律回 503，随后被它自己的发布覆盖，见 [发布配方](../tools/cloud-release/README.md)），
所以新账户上 Deploy 的发布顺序不受服务绑定限制。按绑定排出的最少占位顺序如下，Durable Object 的宿主总在使用者之前：

1. 先发占位：`home`（入口 `HomeApi`、`HomeUiApi`、`OpsAgentApi`、`ShellApps`）、`mail-hero`（入口 `MailHeroUiApi`、`MailIntake`、`Ops`）、`personal-mcp`（入口 `AssistantRecords`、`NewsletterBridge`、`Ops`），以及私有仓库的 2 个 Worker。
2. 依次发布：`fleet` → `model-router` → `newsletter-console` → `recall` → `storage` → `ui` → `ziyixi-notion-publish` → `ziyixi-website` → `books` → `links` → `memory` → `money` → `piano` → `todofy-core` → `traces` → `watch` → `todofy` → `mailsort` → `tasks` → `flows` → `mail-hero` → `api` → `personal-mcp` → `home`。
   互相绑定的 `api`、`books`、`fleet`、`flows`、`home`、`links`、`mail-hero`、`mailsort`、`memory`、`model-router`、`money`、`newsletter-console`、`personal-mcp`、`piano`、`recall`、`storage`、`tasks`、`todofy`、`todofy-core`、`traces`、`ui`、`watch` 靠占位打开循环。

各应用的数据和恢复能力（`[platform]` 声明，`//tools/service-catalog:completeness_test` 逐项核对实现）：

| 应用 | 运行在 | 状态 | 备份 | 账户外副本 | 恢复演练 |
| --- | --- | --- | --- | --- | --- |
| `fleet` | Cloudflare | 无：上报五分钟一次；任务运行、发布历史和指标丢了补不回来，接受 | — | — | — |
| `model-router` | Cloudflare | 有 | R2 `BACKUPS` | 不做：请求日志属 B 级数据，不做第二份 | 自带 |
| `newsletter-console` | Cloudflare | 无 | — | — | — |
| `recall` | Cloudflare | 有 | 存档 `recall-archive-v1` | 不做：存档只写 Dropbox，由 NAS 自行同步一份 | 自带 |
| `storage` | Cloudflare | 有 | R2 `STORAGE_BACKUPS` | Dropbox `storage-copies` | 自带 |
| `ui` | Cloudflare | 无 | — | — | — |
| `website-relay` | Cloudflare | 无 | — | — | — |
| `website` | Cloudflare | 无 | — | — | — |
| `books` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `books-copies` | Storage 每月 |
| `links` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `links-copies` | Storage 每月 |
| `memory` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `memory-copies` | Storage 每月 |
| `money` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `money-copies` | Storage 每月 |
| `piano` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `piano-copies` | Storage 每月 |
| `todofy` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `todofy-copies` | Storage 每月 |
| `traces` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `traces-copies` | Storage 每月 |
| `watch` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `watch-copies` | 自带 |
| `mailsort` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `mailsort-copies` | 自带 |
| `tasks` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `tasks-copies` | Storage 每月 |
| `flows` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `flows-copies` | Storage 每月 |
| `mail-hero` | Cloudflare | 有 | R2 `BACKUP_STORE` | Dropbox `mail-hero-copies` | Storage 每月 |
| `api` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `api-copies` | Storage 每月 |
| `personal-mcp` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `personal-mcp-copies` | 自带 |
| `dashboard` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `home-copies` | Storage 每月 |
| `books-convert` | VPS | 无 | — | — | — |
| `codex-gateway` | VPS | 无：只存 Codex 登录，丢了重新登录即可；卷 `newsletter-auth` | — | — | — |
| `kv-store` | VPS | 有；卷 `kv-store-data` | VPS 作业 `kv-store-backup` | Storage 的 R2 桶（`kv-copies/`） | Storage 每月 |
| `newsletter` | VPS | 有；卷 `newsletter-config`、`newsletter-data` | VPS 作业 `platform-backup` | Storage 的 R2 桶（`vps-copies/`） | Storage 每月 |
| `platform` | VPS | 无：只存每日备份的进度和观测上报的序号，丢了下次运行即重建；卷 `observer-state`、`platform-state` | — | — | — |

换服务器或账户后由 owner 重新做的凭据（不进 vault）：

- `codex-gateway` 的 `codex_login`：换服务器后重新登录 Codex

私有应用的声明和发布在私有仓库。
<!-- END rebuild-plan -->

## Data recovery

空环境 bootstrap 创建空业务状态。历史恢复先停旧写入，保留冻结事件身份、原加密材料、数据库/对象和
Newsletter 状态。按对应手册恢复、验证，再启用写入。

| 应用 | 恢复来源和边界 |
| --- | --- |
| Mail Hero | [每日 R2 副本](../mail-hero/docs/native-backup.md)；空账户先拉回 Dropbox 第二副本并自动恢复（期间拒绝收件），保留事件、对象和投递身份，暂停的投递目标保持暂停 |
| Tasks | [每日 R2 / D1 Time Travel](../tasks/docs/backup.md)，最近 42 份每日备份（六周），另有最新 1 份手动备份；空库先拉回第二副本并自动恢复（期间拒绝写入），核对任务 ID、完成次数和邮件引用 |
| Mailsort | [每日完整 DO 备份](../mailsort/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；空对象在完成恢复前挡住写入，拉回第二副本后自动恢复，在途写入转为历史，不重放 Gmail 副作用 |
| Personal MCP | [每日完整 DO 备份](../personal-mcp/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；空对象在完成恢复前挡住写入，拉回第二副本后自动恢复 Work、定时任务登记和游标；订阅与待投递的事件不恢复，客户端要重新订阅，业务来源从当前状态继续，不重放缺失历史 |
| Watch | [每日 DO 与证据备份](../watch/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；空对象在完成恢复前挡住写入，拉回第二副本后自动恢复 |
| Links | [每日完整 D1 备份 / Time Travel](../links/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；空库在完成恢复前拒绝认证写入（`RESTORE_RUNNING`），拉回第二副本后自动恢复。JSONL 导出不含完整恢复状态 |
| Model Router | [每日数据库与请求正文备份](../model-router/docs/backup.md)，最近 7 份定时备份和最新 1 份手动备份；逐行核对后切换，不备份供应商凭据或恢复在途模型调用 |
| Newsletter | [每日 VPS 备份](../storage/docs/vps-backup.md)：SQLite 的一致快照，按共享格式写进 Storage 的 `vps-copies` 命名空间（Dropbox）。新 VPS 安装时等待 Storage 就绪后自动把最新一份恢复成 Newsletter 数据库（已有数据库则不动） |
| KV store | [每日整库与每小时增量备份](../kv-store/README.md)，写进 Storage 的 `kv-copies` 命名空间（Dropbox）；空盘启动时先恢复最新一份整库和其后的增量，再开始服务 |
| Todofy | [每日 D1 备份 / Time Travel](../todofy/docs/cloudflare-setup.md#7-backups-and-restore)，最近 42 份完整备份（六周）；空库在完成恢复前拒绝早到投递，拉回第二副本后自动恢复；不含供应商 key 和 DO 运行状态 |
| 书架、练琴 | [每日 DO 备份](../books/docs/backup.md)（[练琴](../piano/docs/backup.md)），最近 30 份，清单写明 owner 的每个原文件，第二副本也有；空对象自动拉回并恢复。书的正文由转换器从原文件重新转出，传到一半的文件要重传 |
| 钱的流向 | [每日 DO 备份](../money/docs/backup.md)，最近 30 份；空对象自动拉回并恢复，之后的每日交账补上备份以后的几天 |
| 记忆 | [每日 DO 备份](../memory/docs/backup.md)，最近 30 份；空对象自动拉回并恢复，每条记忆的改动历史也在 |
| 程序入口 | [每日 DO 备份](../api/docs/backup.md)，最近 30 份；空对象自动拉回并恢复，程序恢复为停用，调用记录不备份 |
| 请求追踪 | [每日索引备份](../traces/docs/storage.md)：近两周的明细在库里，更早的每天一个归档文件（保留一年），备份清单写明每个文件；新账户的空对象自动拉回第二副本并恢复 |
| Storage | [每日 R2 备份](../storage/docs/backup.md)与 Dropbox 第二副本 `storage-copies`（不含凭据）：空账户先在控制台重新连接 Dropbox，随后自动拉回并恢复配额、层级、历史用量和回收站批次 |
| 代码仓库 | [每日代码备份](../tools/code-backup/README.md)：两个仓库的全部 ref（git bundle，每周全量、每日增量）、本仓库的 PR/issue/评论记录与 Release 资产，写进 Storage 的 `code-copies` 命名空间（Dropbox），每次都从 Storage 读回演练恢复。GitHub 不可用时，用备份目录里的 `restore.py` 还原成裸仓库，再 `git push --mirror` 到新远端 |
| Recall | [Dropbox 存档](../contracts/recall-archive-v1/README.md)只增不删；空账户重新连接 Dropbox 后自动从存档恢复进空库并保留原 `feed_id`（避免与原存档文件夹冲突），同时保留重连前收到的访问记录 |
| Home | [每日完整 DO 备份](../dashboard/docs/backup.md)，最近 30 份，最新一份另有第二副本；空对象在完成恢复前挡住写入（仍按半小时巡检唤醒其他服务），拉回第二副本后自动恢复，提醒序号跳过 1,000,000，保留网站同步回执（备份后的请求可能再次派发），守护覆盖、配额套餐、用量历史和预期用量窗口回到备份时（之后的用量日从下一天重新记） |

[重建计划](#rebuild-plan)表里有账户外副本的应用，最新完整备份另有一份经 Storage 写到 Dropbox 的副本
（[第二副本](backup-second-copies.md)，键与 R2 中相同）。新账户上不用手动搬，顺序是：
1. 先在 Storage 控制台连接 Dropbox。连接前，各应用和 VPS 作业的调用只会被拒绝，各空应用也挡住写入，不会在空库里写入新数据；
   连接好之后，Storage 先从 `storage-copies` 自动拉回并恢复自己的状态（配额、层级、历史用量与回收站批次），第 5 步的 VPS 恢复也随即继续。
2. 各带第二副本的 Cloudflare 应用（含 Mail Hero 的 `mail-hero-copies`）首次复制前各查自己的命名空间；Storage 还没就绪或没连接 Dropbox 时，
   第一天每 5 分钟、之后每小时再试一次，不会放弃，期间不写新副本，Home 报 `second_copy_failed`（`storage_not_connected` 等）。
   第一天内连接的，几分钟后桶里没有的最新完整副本自动拉回（同样的键，清单最后写，没有 `latest.json` 时补上指向它的一份；
   [拉回](backup-second-copies.md#pull-back-on-a-new-account)）。Recall 则在连接自己的 Dropbox 应用目录后直接从存档恢复。
3. 所有带第二副本的 Cloudflare 应用（书架、钱的流向、练琴、记忆、程序入口、请求追踪、Links、Tasks、Todofy、Home、Mailsort、
   Personal MCP、Watch、Mail Hero、Storage）拉回后都会在空库/空对象上自己恢复，不用逐个手动启动恢复：晚连接几天也一样，
   只要这期间没有往空的应用里强行写入。已有数据时，Home 报 `maintenance_mode`（`store_not_empty`），按该应用的备份手册用一次调用换回旧备份。
   程序入口恢复后每个程序都是停用的，在它的页面上重新启用还要用的，原来的钥匙照旧有效。
4. 仅需离线恢复或恢复历史快照时，再按各应用手册（含 [Mail Hero 手册](../mail-hero/docs/native-backup.md#第二副本)）手动下载和指定
   `backups/<job start>/` 或快照目录恢复。旧账户上首次检查只列一次目录，结果是 `present`。Mail Hero 新账户的快照收件序号若小于旧账户，
   滚动保留认出旧账户的快照后仍暂缓退役 60 天，Home 报 `second_copy_retention_held` 并显示剩余天数。

备份桶由 infra 管理存在性；恢复工具只填空对象或新数据库，Time Travel 的原地恢复另按应用手册操作。
完整账户的拉回、自动恢复、逐表逐行核对与恢复后继续处理已由[重建演练](../tools/rebuild-drill/README.md)（`//tools/rebuild-drill:drill`，
以及私有仓库基于同一接口的私有重建演练）在隔离的合成 workerd 账户与临时 VPS 磁盘上统一覆盖，跨账户的真实生产演练仍待 owner 登录后进行。
Storage 每月把每个第二副本的最新一份（含 VPS 备份）逐表恢复进临时库核对，Mail Hero 的原生快照逐个文件核对大小和 SHA-256
（[恢复演练](../storage/docs/restore-drill.md)），失败或超过 35 天未通过即在 Home 告警；它核对字节、行数和数据库完整性，
不走各应用自己的恢复代码。Storage、Home、Personal MCP、Mailsort、Watch 另外每月在生产里用自己的恢复代码把最新完整备份
恢复进空的临时对象核对，Model Router 每周演练自己的备份，Recall 每月从归档读回（`restore_drill` 见各应用手册），结果进各自的
Ops 状态；其余应用的恢复只有本地测试的证据。
新 VPS 的安装与恢复路径由[干净主机演练](../tools/vps-bootstrap/drill/README.md)持续核对，main 上失败时 Home 报 `actions_vps_drill_failed`；
换账户的第 2 到 4 步由[新账户演练](../.github/workflows/account-drill.yml)（`tools/cloud-bootstrap/account_drill.py`）为一个合成账户
离线核对：改到重建输入的分支合并前必须通过它的快速版，完整版每周在 main 上跑，失败时 Home 报 `actions_account_drill_failed`，
也可以在分支上手动触发。两个演练何时运行、证明了什么见[实施记录](rebuild-verification.md)。
PVC Retain、镜像和 Actions artifact 都不能替代业务数据备份。Codex 登录和外部授权由其原凭据所有者另行恢复。
