# 重建个人云

日常更新：提交代码，等待 main 的 **CI and deploy** 通过（它只检查、构建并发布镜像）；之后 **Deploy** 发布受影响的 Workers 与网站，
并把 CI 发布的镜像按 digest 交给 daemon 更新对应 VPS 服务。
检查或修复运行偏差：在 Actions 打开 **Personal cloud reconcile**，选择 `check` 或 `repair`。

首次部署需要修改 [cloud.toml](../config/cloud.toml)，填写仓库外的一个私有 JSON，运行 bootstrap，再做一次 VPS 主机初始化。
资源 ID 自动写入 [resources.toml](../config/resources.toml)。账户启用、OAuth 注册和应用登录需要 owner 完成。
发布顺序和各应用的数据清单见 [重建计划](#rebuild-plan)，历史恢复见 [恢复边界](#data-recovery)，实际验收见 [实施记录](rebuild-verification.md)。

## 1. 准备账户

准备 GitHub 仓库、Cloudflare 域名和 Ubuntu 24.04 amd64 VPS。启用 Workers Free、R2、Zero Trust。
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
全新 VPS 的 `expected_daemons` 使用 `k3s`、`ssh`、`cloudflared_platform`；沿用旧 SSH Tunnel 的节点才加入 `cloudflared`。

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

后文在仓库根目录运行。路径改成自己的值：

```sh
uv python install
cloud_python="$(uv python find "$(cat .python-version)")"
cloud_private="$HOME/.config/todofy-cloud/bootstrap.json"
cloud_repo="<owner>/<repository>"
```

换了 GitHub 仓库时，按新仓库的数字 ID 重写主机 agent 的生产信任策略（[host-converge-v1](../contracts/host-converge-v1/README.md#trust-policy)
固定仓库名与 ID；bundle 构建拒绝仓库名与 `cloud.toml` 不符的策略，clean-host 演练核对 ID），与配置一起提交：

```sh
"$cloud_python" tools/vps-bootstrap/bundle_agent.py --repository-id "$(gh api "repos/$cloud_repo" --jq .id)"
```

首次准备新文件：

```sh
"$cloud_python" tools/cloud-bootstrap/bootstrap.py prepare \
  --mode fresh --private-file "$cloud_private" \
  --output "$HOME/.config/todofy-cloud/prepared.json"
cloud_private="$HOME/.config/todofy-cloud/prepared.json"
"$cloud_python" tools/cloud-bootstrap/bootstrap.py check --mode fresh --private-file "$cloud_private"
```

成功结果：`input_ready`。如果输出 `missing`，补列出的凭据，再运行 `check`；重复运行保留已生成密钥。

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
`cloud` 写入 `config/resources.toml` 后已运行这三个生成器（配置、目录与 Home 的账户清单），上面再运行一次只为确认无差异。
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
`WEBSITE_LEGACY_REPOSITORY` 仅恢复旧网站发布记录时填写，空环境留空。首次内容要求见 [Website 发布](../website/docs/release.md)。
网站读取凭据只交给 Actions；网站同步 Worker 只需要目标仓库的 Actions 读写和 Deployments 只读令牌。
每日同步在 `website/relay/wrangler.toml` 的 `triggers.crons` 与 `DAILY_SYNC_CRON` 中配置，默认两者均为 `17 10 * * *`（UTC）；无需 Notion 按钮或状态字段。
Home 的“立即同步”与每日同步共享现有发布队列，真实检查和上线状态见 [网站同步运行说明](../website/relay/README.md)。

全量运行：

```sh
gh workflow run ci.yml --ref main -R "$cloud_repo" -f app=all
gh run list --workflow ci.yml -R "$cloud_repo"
gh run watch <本次 run ID> --exit-status -R "$cloud_repo"
```

成功结果：Newsletter、Platform、Codex gateway 和 KV store 四个镜像已发布，run artifact 中有 `vps-bootstrap-<完整 SHA>`。
全部 Worker、网站与 VPS 服务由这次 CI 成功后的 **Deploy** 运行发布（`gh run list --workflow deploy.yml -R "$cloud_repo"`，日志每个发布一行 `DEPLOY_RELEASE`）；
Home 要等私有应用的固定版本发布后才发布，由 Private lane 或之后的 Deploy 运行完成。
`VPS_DEPLOY_ENABLED=false` 时服务器部署等待一次性安装。
静态网站是异步发布，另确认 **Website release** 成功；Deploy 的派发成功只代表已启动它。

网站或外部凭据错误在对应 job 处理，无需重建数据库。

全新仓库首次创建的四个 GHCR 镜像默认私有。在 GitHub 的 **Packages** 分别打开
`<仓库名>-newsletter`、`<仓库名>-platform`、`<仓库名>-codex-gateway` 和 `<仓库名>-kv-store`，进入 **Package settings → Change visibility → Public**。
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

成功结果：`complete_held`。K3s、专用 Tunnel、daemon 和 observer 已安装，Newsletter 暂不接新工作。
示例 Newsletter 使用 mock 模式且禁真实发送，可先验收空服务。首次安装时要启用真实处理，先按
[Newsletter 配置](../newsletter/README.md)准备 Router URL/独立口令及发信凭据，将私有输入的 `vps.newsletter_env`
改为对应的 live/codex 设置。Codex 订阅登录属于 [Codex gateway](../codex-gateway/README.md)：用 `vps.old_paths.auth`
指定登录目录，安装器把它导入 gateway 挂载的 `newsletter-auth` 卷（沿用原名），Newsletter 不挂载它。
已安装后更改 Secret 或登录状态属于 owner 的一次维护操作，daemon 不会替你修改它们。
mock 服务健康不代表真实摘要通过。
启动首次发布：

```sh
gh variable set VPS_DEPLOY_ENABLED --body true -R "$cloud_repo"
gh workflow run ci.yml --ref main -R "$cloud_repo" -f app=platform
```

首次 main SHA 必须与安装包一致。成功结果：这次 CI 成功后的 Deploy 运行里 **VPS deploy** 显示 ready，daemon 核对两个实际 digest，Fleet 收到新鲜观测，Home 显示相同状态。
KV store 单独发布，另由变量 `KV_STORE_DEPLOY_ENABLED` 控制（bootstrap 设为 false）：要启用时设为 true，再运行
`-f app=kv-store`。启用前先运行 Private administration 的 `k3s-enable-kv-store`（登记它的卷和工作负载），再按下一段装上 Flux：
KV store 由 Flux 发布，没有 Flux 时它的发布任务等 20 分钟后失败。

[Flux](../platform/flux/README.md) 也由 Private administration 装上：`k3s-apply` 依次应用 `platform/flux/controllers` 与
`platform/flux/releases`，之后由它接管的服务自己取 Deploy 已发布的版本，不用再触发。安装包不含 Codex gateway：装好 Flux 之前，
它在 Fleet 与 Home 上显示缺失，Model Router 的发布也等它。

安装器随 foundation 应用平台命名空间的[工作负载准入策略](../platform/k3s/admission/README.md#delivery)，重建的主机由此
带上它；已安装的主机先由 Private administration 的 `host-arm` 操作、之后由 Deploy 的 Observer workload access job 在它发布的
每个平台发布之前应用它（两者都由后续变更接入），主机上没有
任何步骤。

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
Tasks 的服务与数据边界见 [设计](../tasks/docs/design.md)；已有任务迁移按 [导入与切换](../tasks/docs/import.md)核对后再启用写入。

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

每日和成功发布后也执行检查；成功发布后的检查不比对 Worker（CI 已核验它发布的 Worker），全部 Worker 在每日和手动运行时比对。
`PERSONAL_CLOUD_AUTO_REPAIR=true` 开放常规自动修复，首次上线先保持 false。
各服务与正常发布共用锁，锁内重新确认目标。Worker 使用最后一次核验成功的源码；VPS 修复当前已接受的 release，另建事务和排空 ID。
无差异时跳过部署和重启。Fleet 显示检查时间、差异和下一步，Home 提醒仍可关闭。

| 结果 | 下一步 |
| --- | --- |
| clean | 无需操作 |
| repairable | 运行 repair，等待实际状态再次核验 |
| Access/密钥/字段归属变化 | 无需操作：Infra auto apply 用最新通过 CI 的 main 自动应用，随后再对账；若它停下（删除、替换、移除或重建已消失的对象），核对地址表后按 expect 在 main 上运行 Infra apply |
| 数据库、桶、DO 或 PVC 身份缺失/变化 | 进入恢复，普通 repair 不创建空资源替代 |
| `D1_AHEAD_OF_SOURCE` | 一次发布已迁移 D1 但检查失败、留在新版本：repair 不放回旧代码，由 Deploy 重试或修复后的新提交向前修好 |
| 修复事务 held/failed | 处理错误后运行下方修复 resume，填写该修复的原 `releases/<UUID>` |
| 普通发布 held/failed | 处理错误；daemon 在重试时间后自己继续它（见下方） |
| daemon、K3s 或 Tunnel 不可达 | 恢复宿主入口 |

Infra apply 的 expect 只绑定动作计数和地址/动作指纹，不比较属性值和 SHA：重新计划后地址或动作不同会拒绝，只有值变化不会。
只在 main 仍是该摘要 `Source` 时派发；之后有新提交就重新运行 `check` 再审。
人工暂停和运维开关保留，修复不自动开启业务。

恢复同一次操作，保留其请求身份：

```sh
# Personal cloud reconcile 创建的修复事务
gh workflow run personal-cloud-reconcile.yml --ref main -R "$cloud_repo" \
  -f operation=resume -f 'resume_release=releases/<原修复UUID>'
```

Deploy 创建的普通发布（包括首次激活）不用派发：daemon 在 `platform/intent.toml` 的重试时间后自己继续它。

## Host recovery

### 主机地址变化

当前 bootstrap 用专用稳定节点地址和明确的集群上游 DNS，避免 DHCP 变更后控制面端点或 CoreDNS 仍使用旧值。
这不是依赖周期重启的修补。固定网络配置、冲突检查、一次性旧主机迁移与核验由
[VPS bootstrap](../tools/vps-bootstrap/README.md#fixed-node-address-and-dns)维护；不要在多个文档复制宿主实现细节。

已安装节点若仍使用旧 bootstrap，应先核对其版本并按该手册完成授权迁移。没有新鲜 API/DNS/工作负载证据时，
不能把一次命令退出或 Pod Running 当作恢复。业务数据、账本和 PVC 保留，修复之后继续原发布身份。

### 宿主入口或运行资源损坏

保留原安装包和每次接受版本的 bundle。下载与当前接受发布一致且 **VPS bootstrap bundle** job 成功的 artifact，传入 VPS 后执行：

```sh
/usr/bin/python3 -E -s <新 bundle>/installer/recover.py \
  --installed-bundle <原安装 bundle> --bundle <新 bundle>
```

成功结果：`runtime_restored`。入口恢复保留 Secrets、PVC 和账本，再从 Actions 继续原发布。
它核对原安装身份和账本接受版本；缺失磁盘数据、错误 bundle 或未知归属会停止。
它同时写入[固定节点地址与 DNS](#主机地址变化)，并在 K3s 重启后按需替换一次 CoreDNS、在恢复的 daemon Pod 里核对 API 与 DNS；
原安装 bundle 早于固定地址时，只接受这一处已审核的 K3s 文件差异。
平台 connector 按主机形态恢复（[细节](../tools/vps-bootstrap/README.md#connector-on-recovery)）：A/B 之前的主机重写并重启单一的
`cloudflared-platform.service`；A/B 主机只重启活动槽位和升级 `.path`，从不写入或启动单一单元，遗留的会被停止并停用。
恢复不在两种形态之间迁移，迁移用下面的[收敛](#宿主组件收敛)。它同时载入 bundle 里的 observer AppArmor profile，替换它所取代的旧版本；
已安装主机只经这一步或收敛拿到新版本。
恢复和收敛只接受当前已接受发布的 bundle，而只有 main 上的 Newsletter 与平台发布才生成 bundle；只改安装器或 profile 不选中任何发布，
所以这类改动要等下一次这样的发布，或 owner 为它手动触发一次（见下面的[收敛](#宿主组件收敛)）。
恢复从不安装固定版本：bundle 的 `versions.json` 与原安装不同时，K3s 与 connector 各自须是该 bundle 的构建、
上次收敛记录的构建（收敛之后，或回滚把 K3s 留在固定版本之后），或原安装的构建（K3s 只在没有收敛记录过 K3s 构建时：
Kubernetes 不支持降级；原安装的 K3s 同时也是该 bundle 的固定版本时除外），否则停下待审；connector 还可以是 root 的已提交历史
（升级桥的 `state/committed.json`，root 的 0600 文件）里的任一构建。收敛记录必须是 root 的 0600 文件，
否则（或读不了）恢复在改动主机之前停下（`CONVERGE_MARKER_INVALID`），收敛也一样。
宿主服务故障需要管理员操作，日常部署和运行资源修复通过 daemon HTTP API 完成。
即使其他 job 失败，成功生成的同 SHA bundle 仍可用于该发布。Actions artifact 保留 30 天；下载后自行保留。
过期时用原接受 SHA 和账本中的两个 digest，按 [固定 bundle 生成命令](../tools/vps-bootstrap/README.md#build-the-public-bundle)重新生成。

### 宿主组件收敛

已安装主机的 connector 形态与槽位单元、升级助手、主机 agent 与 K3s 由 GitHub 工作流经 root 的主机 agent（`contracts/host-converge-v1`）收敛，不要求在 VPS 上登录执行；Fleet 只报告 `host_component_outdated` 与收敛状态，从不升级。平台 connector 在收敛把主机迁到[升级桥](../tools/vps-bootstrap/README.md#connector-upgrade-bridge)之后，随下一次 Newsletter 与平台发布换成镜像钉住的构建（root 的助手先起新槽位、过健康门，发布的轮询经新 connector 到达后才确认，否则自己回滚）；还没收敛到升级桥的主机（没有协议标记）随第一次收敛迁移。

- **常规收敛（Deploy 自动驱动）：** `main` 上每次包含 Newsletter 与平台发布的 `CI and deploy` 构建并发布带 attestation 的 `vps-bundle-<SHA>` 镜像，并由 `vps-host.yml` 签发绑定该规范意图的 OIDC 令牌（产物 `vps-host-intent-<SHA>`）；随后的 `Deploy`（`VPS host converge` job，与 VPS 发布共用 `vps-production` 并发组）将意图存入发布守护进程（`SetHostIntent`）并触发 `StartHostConverge`。只改安装器、AppArmor profile 或 `versions.json` 不自动选中平台发布，如需立即生成新 bundle，可手动派发一次 `CI and deploy`（会重新发布 Newsletter 与平台工作负载，避开 Newsletter 每日运行）：

```sh
gh workflow run ci.yml --ref main -R "$cloud_repo" -f app=platform
```

- **首次启用或破窗修复（`host-arm`）：** 没有启用主机 agent 的主机（或被锁定需要清理并触发恢复的主机）不登录 VPS，而是由具有权限的操作者或 agent 在 GitHub 上派发一次 `Private administration` 的 `host-arm` 操作：

```sh
gh workflow run private-admin.yml --ref main -R "$cloud_repo" -f operation=host-arm
```

`host-arm` 在 GitHub 一侧选出 `main` 上最近一次签发成功的 `vps-bundle-<SHA>` 镜像并核对签名意图与 attestation（`tools/deploy-state/host_input.py --latest-bundle`），以集群管理身份在临时命名空间运行一次性按摘要固定的 Job（`host-agent arm`，`finally` 中必然清理命名空间）写入/修复 agent、信任策略、systemd 单元与不回退的下限，并启用 `host-converge.path`；成功后自动派发一次 `vps-host-converge.yml` 对守护进程已存的意图发起收敛。该操作幂等，在已启用主机上不会降低下限。

- **单独重跑已存意图的收敛：** 不触发新平台发布时，可直接派发 `VPS host converge`（`vps-host-converge.yml`，复用守护进程已保存的意图，不重新签名）：

```sh
gh workflow run vps-host-converge.yml --ref main -R "$cloud_repo"
```

结果只从 GitHub job 日志（`HOST_CONVERGED` / `HOST_ALREADY_CONVERGED` / 固定错误码）、发布守护进程的 `GetNodeStatus.host` 与 Fleet/Home 读取：

成功结果：`CONVERGED`（对应脚本 `converged`）；已经收敛的主机回答 `ALREADY_CONVERGED`（`already_converged`），什么都不改。它把 A/B 之前的主机迁到槽位 `a`：新连接先起来、
通过升级助手同样的健康检查后才停旧单元；槽位单元变了的 A/B 主机同样经另一个槽位换上新单元（只有升级 `.path` 和它的服务变了时
只重启 `.path`，运行中的槽位不动）。它同时放上 bundle 的静态升级助手、删掉旧的 Python 助手、给升级桥的目录设好属主，`.path`
运行之后写下 root 的已提交历史（钉住的构建）和协议标记。它还按 arm 的规则放上主机 agent 的文件和目录（agent、信任
策略、三个单元、`state/installed.json` 与主机缺的 `host-converge/` 目录），从不启用、停用或启动 agent 的单元（只有 `host-arm`
启用），所以要用 main 上带 agent、序号不小于 1 的 bundle，并可能回答 `CONVERGE_AGENT_*`、`CONVERGE_BUNDLE_*` 或
`CONVERGE_HOST_CONVERGE_LAYOUT_INVALID`（见 [VPS bootstrap 的收敛一节](../tools/vps-bootstrap/README.md#converge)）。
收敛整个运行（`--rollback` 也是）持有
[共享主机锁](../tools/vps-bootstrap/README.md#host-lock) `/var/lib/personal-cloud/host.lock`（没有就先建：root、0644、空文件；
恢复同样会建并持有它），升级助手、安装和 `host-arm` 也各自持有它：
锁被别人持有时（例如升级助手正在跑）收敛在改动前停下（`CONVERGE_HOST_BUSY`，等对方跑完再跑），锁文件不是 root 的普通文件时
停下（`HOST_LOCK_INVALID`）。root 的已提交历史里有比 bundle 的 connector 固定版本更新的构建时在改动前停下待审
（`CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED`），同一版本另一个摘要也一样（`CONVERGE_CONNECTOR_SHA_CONFLICT_REVIEW_REQUIRED`）；
没有历史不受限，历史读不了、不是 root 的 0600 文件或不合合同格式时停下（`CONVERGE_CONNECTOR_HISTORY_INVALID`）。
勘察要改什么、下载和保留原件之前先停 `.path` 并解开两个升级单元的启动上限，换好 connector 才再启动它；这之间才起来的助手看到
锁被占，回答 `HOST_BUSY` 后退出，收敛最多等它 15 秒，过后仍在跑就在保留任何东西之前停下（`CONVERGE_UPGRADE_HELPER_RUNNING`），
只照原样启动 `.path`，不在助手底下放回文件；丢掉助手被打断时留下的 pending 运行
（保留尝试次数）和槽位里的 `cloudflared.previous`、`.cloudflared.download`，另一个槽位留着在跑的候选也停掉。再把 connector 与 K3s 换成
`platform/versions.json` 的固定版本，每个下载都先核对 SHA-256；connector 收敛之后才换 K3s，并等 API 与节点 Ready。K3s 只前进、
一次最多一个小版本：比节点 kubelet 旧或跳过小版本的固定版本在改动前就停下待审（`CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`），
要分几次发布一级一级升。新 K3s 用主机现有的 `k3s.service` 和 `config.yaml` 重启，收敛不改它们，所以要求二者是 bundle 渲染的内容
（或固定节点地址之前的那一版）；否则在改动前停下待审（`CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED`）。节点 kubelet 不是固定版本时
（二进制已到位但没重启）也不算已收敛；二进制已是固定版本、而 API 在期限内说不出节点的 kubelet 时，在改动前停下
（`CONVERGE_CLUSTER_UNAVAILABLE`），不把它当成要重启的主机。connector 收敛的检查要求活动槽位与 `.path` 单元恰好是
`active`：退出后正在重启（`activating`）的槽位不算，但改动之后的检查给它槽位健康检查的时间回到 `active`。换 K3s 之前读不到
systemd 里 `k3s.service` 的状态时，在 K3s 改动之前停下并回滚（`CONVERGE_K3S_INVOCATION_UNKNOWN`），K3s 没变。
主机的 kubectl 就是 K3s 自带的 `k3s kubectl`，随 K3s 一起更新；`versions.json` 里的 `kubectl` 不装到任何地方，改它不会改变主机。

任一步失败或中断都会由主机 agent 自动把原文件和单元状态放回（connector 先回）并报告 `ROLLED_BACK_*`（脚本 `rolled_back`）。唯一的例外是 K3s：新版本一旦放到位就可能
已经启动，而 Kubernetes 不支持降级，所以回滚从不换回原来的 K3s。K3s 留在哪个构建看它的二进制：是固定版本（可能已经启动）就留下，
还是原来的构建（写入没发生，K3s 没变过）就不动；两者都不是时，主机进入 `CONVERGE_K3S_BINARY_REVIEW_REQUIRED` 锁定，由 owner 审查，回滚不记录也不重启它。
留在固定版本时，回滚把它记进收敛记录（恢复因此接受它，之后的收敛会替换它）；只有 K3s 在二进制换掉之后没有再启动过（systemd 的
invocation 还是运行在固定版本二进制放到位之后记下的那个，或者运行在记下之前就被切断，旧构建可能还在跑），或者根本没在运行时，才重启
`k3s.service`；已经启动过的只等它，慢的 API 回答或慢的启动都不会让它再重启。然后等节点在固定版本上 Ready，结果带
`"k3s": "kept_pinned"`；之后再派发一次收敛即可。如果回滚未完成或阶段文件缺失导致锁定（`CONVERGE_ROLLBACK_INCOMPLETE`、`STAGE_MISSING`、`HOST_STATE_INVALID`），派发一次 `Private administration` `host-arm` 可在 GitHub 侧幂等修复状态并排队一次 `host-converge-recover.service` 回滚收尾（仅当锁定码为 `CONVERGE_K3S_BINARY_REVIEW_REQUIRED` 或集群不可达时才需人工介入）。细节见 [VPS bootstrap](../tools/vps-bootstrap/README.md#converge) 与 [host-converge-v1](../contracts/host-converge-v1/README.md)。

## Rebuild plan

<!-- BEGIN rebuild-plan -->
<!-- 由 tools/service-catalog/rebuild_order.py --write 按绑定和 app.toml 的 [platform] 生成，不要手改。 -->

Cloudflare 拒绝绑定账户里还没有的 Worker。每次正常发布前，发布配方先给缺的被绑定 Worker 发一个占位
（只导出绑定用到的入口、一律回 503，随后被它自己的发布覆盖，见 [发布配方](../tools/cloud-release/README.md)），
所以新账户上 Deploy 的发布顺序不受服务绑定限制。按绑定排出的最少占位顺序如下，Durable Object 的宿主总在使用者之前：

1. 先发占位：`home`（入口 `HomeApi`、`OpsAgentApi`、`ShellApps`）、`personal-mcp`（入口 `AssistantRecords`、`NewsletterBridge`、`Ops`），以及私有仓库的 2 个 Worker。
2. 依次发布：`fleet` → `model-router` → `newsletter-console` → `recall` → `storage` → `ui` → `ziyixi-notion-publish` → `ziyixi-website` → `links` → `mailsort` → `money` → `todofy-core` → `todofy` → `mail-hero` → `tasks` → `watch` → `home` → `personal-mcp`。
   互相绑定的 `fleet`、`home`、`links`、`mail-hero`、`mailsort`、`model-router`、`money`、`newsletter-console`、`personal-mcp`、`recall`、`storage`、`tasks`、`todofy`、`todofy-core`、`ui`、`watch` 靠占位打开循环。

各应用的数据和恢复能力（`[platform]` 声明，`//tools/service-catalog:completeness_test` 逐项核对实现）：

| 应用 | 运行在 | 状态 | 备份 | 账户外副本 | 恢复演练 |
| --- | --- | --- | --- | --- | --- |
| `fleet` | Cloudflare | 无：只存最近一次上报和指标，下次上报即重建 | — | — | — |
| `model-router` | Cloudflare | 有 | R2 `BACKUPS` | 不做：请求日志属 B 级数据，不做第二份 | 自带 |
| `newsletter-console` | Cloudflare | 无 | — | — | — |
| `recall` | Cloudflare | 有 | 存档 `recall-archive-v1` | 不做：存档只写 Dropbox，由 NAS 自行同步一份 | 自带 |
| `storage` | Cloudflare | 有 | R2 `STORAGE_BACKUPS` | 不做：副本存回自己护不住自己，只留 R2 | 自带 |
| `ui` | Cloudflare | 无 | — | — | — |
| `website` | Cloudflare | 无 | — | — | — |
| `links` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `links-copies` | Storage 每月 |
| `mailsort` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `mailsort-copies` | 自带 |
| `money` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `money-copies` | Storage 每月 |
| `todofy` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `todofy-copies` | Storage 每月 |
| `mail-hero` | Cloudflare | 有 | R2 `BACKUP_STORE` | Dropbox `mail-hero-copies` | Storage 每月 |
| `tasks` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `tasks-copies` | Storage 每月 |
| `watch` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `watch-copies` | 自带 |
| `dashboard` | Cloudflare | 有 | R2 `HOME_BACKUPS` | Dropbox `home-copies` | Storage 每月 |
| `personal-mcp` | Cloudflare | 有 | R2 `BACKUPS` | Dropbox `personal-mcp-copies` | 自带 |
| `codex-gateway` | VPS | 无：只存 Codex 登录，丢了重新登录即可；卷 `newsletter-auth` | — | — | — |
| `kv-store` | VPS | 有；卷 `kv-store-data` | VPS 作业 `kv-store-backup` | Storage 的 R2 桶（`kv-copies/`） | Storage 每月 |
| `newsletter` | VPS | 有；卷 `newsletter-config`、`newsletter-data` | VPS 作业 `platform-backup` | Storage 的 R2 桶（`vps-copies/`） | Storage 每月 |
| `platform` | VPS | 有；卷 `observer-state`、`platform-state` | VPS 作业 `platform-backup` | Storage 的 R2 桶（`vps-copies/`） | Storage 每月 |

换服务器或账户后由 owner 重新做的凭据（不进 vault）：

- `codex-gateway` 的 `codex_login`：换服务器后重新登录 Codex

私有应用的声明和发布在私有仓库。
<!-- END rebuild-plan -->

## Data recovery

空环境 bootstrap 创建空业务状态。历史恢复先停旧写入，保留冻结事件身份、原加密材料、数据库/对象、
Newsletter 状态及 daemon 发布账本。按对应手册恢复、验证，再启用写入。

| 应用 | 恢复来源和边界 |
| --- | --- |
| Mail Hero | [每日 R2 副本](../mail-hero/docs/native-backup.md)；保留事件、对象和投递身份 |
| Tasks | [每日 R2 / D1 Time Travel](../tasks/docs/backup.md)，最新 7 份和最近 6 个 ISO 周各最新 1 份，另有最新 1 份手动备份；核对任务 ID、完成次数和邮件引用。重新导入旧 Todoist 不是当前恢复路径 |
| Mailsort | [每日完整 DO 备份](../mailsort/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；只恢复空对象，在途写入转为历史，不重放 Gmail 副作用 |
| Personal MCP | [每日完整 DO 备份](../personal-mcp/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；恢复 Work、订阅和游标，业务来源从当前状态继续，不重放缺失历史 |
| Watch | [每日 DO 与证据备份](../watch/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；恢复空对象，旧通知不重发 |
| Links | [每日完整 D1 备份 / Time Travel](../links/docs/backup.md)，最近 30 份定时备份和最新 1 份手动备份；逐行核对后切换。JSONL 导出不含完整恢复状态 |
| Model Router | [每日数据库与请求正文备份](../model-router/docs/backup.md)，代码保留最新 7 份完整的每日副本；不备份供应商凭据或恢复在途模型调用 |
| Newsletter 与发布账本 | [每日 VPS 备份](../storage/docs/vps-backup.md)：两个 SQLite 的一致快照，按共享格式写进 Storage 的 `vps-copies` 命名空间（Dropbox）。新 VPS 安装时，安装器在任何服务启动前自动把最新一份恢复成 Newsletter 数据库（已有数据库则不动）；发布账本属于原主机，新安装另起，旧账本只按需离线恢复查看 |
| Todofy | [每日 D1 备份 / Time Travel](../todofy/docs/cloudflare-setup.md#7-backups-and-restore)，最新 7 份完整备份；恢复期间保持 `TODOFY_PROCESSING_PAUSED`，不含供应商 key 和 DO 运行状态 |
| Storage | [每日 R2 备份](../storage/docs/backup.md)：只恢复进新的空存储对象；Dropbox 授权不在备份里，恢复后 owner 重新连接 |
| 代码仓库 | [每日代码备份](../tools/code-backup/README.md)：两个仓库的全部 ref（git bundle，每周全量、每日增量）、本仓库的 PR/issue/评论记录与 Release 资产，写进 Storage 的 `code-copies` 命名空间（Dropbox），每次都从 Storage 读回演练恢复。GitHub 不可用时，用备份目录里的 `restore.py` 还原成裸仓库，再 `git push --mirror` 到新远端 |
| Recall | [Dropbox 存档](../contracts/recall-archive-v1/README.md)只增不删；没有恢复回 Worker 的工具，存档本身就是历史 |
| Home | [每日完整 DO 备份](../dashboard/docs/backup.md)，最近 30 份，最新一份另有第二副本；只恢复空对象，提醒序号跳过 1,000,000，保留网站同步回执（备份后的请求可能再次派发），守护覆盖、配额套餐、用量历史和预期用量窗口回到备份时（之后的用量日从下一天重新记） |

[重建计划](#rebuild-plan)表里有账户外副本的应用，最新完整备份另有一份经 Storage 写到 Dropbox 的副本
（[第二副本](backup-second-copies.md)，键与 R2 中相同）。新账户上不用手动搬，顺序是：
1. 先按 [Storage 手册](../storage/docs/backup.md#step-by-step)恢复 Storage，再在它的控制台连接 Dropbox（没有 Storage 备份就直接连接）。
   在此之前各应用和 VPS 作业的调用只会被拒绝，不影响 Storage 恢复；第 5 步的 VPS 恢复也要等连接好之后再做。
2. Home、Tasks、Personal MCP、Links、Mailsort、Watch 首次复制前各查自己的命名空间；Storage 还没恢复或没连接 Dropbox 时每小时
   再试一次，不会放弃，期间不写新副本，Home 报 `second_copy_failed`（`storage_not_connected` 等）。连接后一小时内，桶里没有的
   最新完整副本自动拉回（同样的键，清单最后写，没有 `latest.json` 时补上指向它的一份；
   [拉回](backup-second-copies.md#pull-back-on-a-new-account)）。
3. owner 按各应用手册启动恢复。新账户上的应用已经自己备份过时 `latest.json` 指向那份新的，恢复时要写明拉回的 `backups/<job start>/`。

旧账户上这次检查只列一次目录，结果是 `present`。Todofy 还没有自动拉回：把 `todofy-copies` 里的
`backups/<job start>/` 下载进新桶再恢复。Mail Hero 保留最新 7 份完整快照、第 7 份所在日的全部快照和最近一次演练通过的快照。
对象文件在命名空间根目录的 `objects/` 下只存一次。把 `snapshots-v2/<日期>/<ID>/`
和它的 manifest 列出的 `objects/…` 放回同一快照目录，就是原快照，再按
[Mail Hero 手册](../mail-hero/docs/native-backup.md#第二副本) 离线恢复。新账户的快照收件序号从头开始，滚动保留认出
旧账户的快照后暂缓退役 60 天，Home 报 `second_copy_retention_held` 并显示剩余天数：在此之前下载恢复。

备份桶由 infra 管理存在性；恢复工具只填空对象或新数据库，Time Travel 的原地恢复另按应用手册操作。
拉回并恢复的整条路径有 Mailsort 的 workerd 测试（真实服务绑定，拉回后恢复进新对象、行数一致），跨账户的生产演练仍未进行。Storage 每月把每个第二副本
的最新一份（含 VPS 备份）逐表恢复进临时库核对，Mail Hero 的原生快照逐个文件核对大小和 SHA-256
（[恢复演练](../storage/docs/restore-drill.md)），失败或超过 35 天未通过即在 Home 告警；它核对字节、行数和数据库完整性，
不走各应用自己的恢复代码。Storage、Home、Personal MCP、Mailsort、Watch 另外每月在生产里用自己的恢复代码把最新完整备份
恢复进空的临时对象核对（`restore_drill` 见各应用手册），结果进各自的 Ops 状态；Tasks、Links 自己的恢复代码只有本地
workerd 证据。其余 DO 的完整历史恢复也未完成。
新 VPS 的安装与恢复路径由[干净主机演练](../tools/vps-bootstrap/drill/README.md)在 GitHub 的全新 Ubuntu 24.04 runner 上持续核对
（安装路径变更时和每周；合成备份、本地镜像仓库和替身服务），main 上失败时 Home 报 `actions_vps_drill_failed`。
换账户的第 2 到 4 步由[新账户演练](../.github/workflows/account-drill.yml)（`tools/cloud-bootstrap/account_drill.py`）持续核对：
为合成账户改写配置、用示例私有输入跑 `prepare`/`check`、从空状态离线计划 bootstrap HCL（只许 create）、导出“已应用”的结果并
生成 VPS 私有文件，再跑所有输入变了的测试，要求旧账户的 ID 不留在生成范围外（main 上重建路径变更时、每周和手动触发；分支推送
不跑，要核对分支就在该分支手动触发；不连 Cloudflare 或 GitHub），main 上失败时 Home 报 `actions_account_drill_failed`。改写只做一次：计划 job 按 CI 的分组
（[drill_shards.py](../tools/bazel/ci/drill_shards.py) 复用 `plan.target_groups`，workerd 与浏览器测试各分进自己的分片）把测试
分给并行的 job，各分组的并集不等于查出的全部测试就失败；每个 job 应用计划 job 的改写补丁，核对补丁、改动清单和整份差异的摘要后
才跑，某个目标构建失败也继续构建并测试本组其余目标（`--keep_going`；测试失败本来就不会中断本组）。没有测试读到改动的文件时算通过。
PVC Retain、镜像和 Actions artifact 都不能替代业务数据备份。Codex 登录和外部授权由其原凭据所有者另行恢复。
