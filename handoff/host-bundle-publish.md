Branch: claude/project-thread-299qaa-bundle-publish
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

# 发布 bundle 并签发意图（系列 PR 5）

`handoff/host-converge-github.md` 的 PR 5，在 PR 4（#787）之后。合入后，main 上构建 bundle 的 CI 多发布一个镜像标签、
签发一份意图并由 CI 自己读回；没有东西到主机，agent 仍未启用。任何一步都不要求谁在 VPS 上运行或查看什么。

## 已完成

- **共享包。** `bundle_tar.py` 从 `drill/` 移到 `tools/vps-bootstrap/host-bundle/`（演练与 CI 共用），加上 `check`、
  `digest`、`digests` 与打包命令。
- **package-vps** 把 bundle 打成一个 tar，另传产物 `vps-bundle-<sha>`（7 天），tar 的 SHA-256 与大小作 job 输出。
- **`VPS bundle publish`**（ci.yml，main）：`bundle_image.py` 只收摘要与大小等于构建 job 输出的 tar，作为唯一的未压缩层
  推成 platform 包的 `vps-bundle-<sha>`（入口 `/bundle/installer/host-agent`），再 attest；`image` 输出只在 attestation
  成功后才有。不用 Bazel 与 Docker。
- **`vps-host.yml`**（只有 `workflow_call`，`image` 非空时由 ci.yml 调用）：`intent` job（`host_intent.py`）核对后签发，
  输出 `intent` 与 `token`；`converge` job（`host_verify.py`）匿名拉标签，用 tar 里的 agent 跑 `verify`，答复打成 notice
  或 warning。
- **Deploy**：`desired.py` 拒绝 `service-<sha>` 背后 bundle 形状的镜像（`DEPLOY_IMAGE_UNVERIFIED`）。
- 工作流登记、CI 指标、测试、`docs/ci-cd.md`、合同与 README；评审意见（下面“决定”的后六条）已改。

## 决定

owner 把细节交给实现者；以下已定。

- tar 在 package-vps 里从 Bazel 的输出打（目录产物丢权限）；推送用标准库的 OCI 客户端（`docker push` 重压缩层，oras、
  crane 要下载未钉住的工具）。config 与 manifest 不带时间，同一 tar 同一摘要。发布 job 用自己的并发组。
- 本 PR 不给 `vps-host.yml` 加自己的触发（单独派发要等 PR 6、7 的 RPC）；加派发时 `intent` job 不得在派发本文件时运行，
  调用方仍只有 ci.yml。
- 只签构建 job 打的那份 tar：任何 job 都能按名字替换产物，job 输出只有产生它的 job 能写（`BUNDLE_IMAGE_NOT_PACKED`、
  `INTENT_BUNDLE_NOT_PACKED`）。
- bundle 镜像与 platform 运行时镜像同包、同 provenance。Deploy 按形状拒绝：GET manifest，摘要自己算，唯一一层是未压缩
  tar 即拒；不另开包（新包要 owner 设成公开）。标签不挪（`BUNDLE_IMAGE_TAG_TAKEN`）。
- 凭据只发往 registry 自己的 scheme 与主机；重定向与上传 Location 降级即拒。
- `intent` 用 `environment: production`；`converge` 用 `deployment: false`。签发前全部重查；令牌不屏蔽，请求令牌经 curl
  标准输入。`converge` 用已提交的策略和在线 JWKS，层按摘要取。合同 v1 冻结：脚本的码只在日志与注解里。
- 失败语义：PR 7 之前没有消费者，打包与 tar 上传两步、`vps-bundle-publish` 与 `intent` 都 `continue-on-error`，失败是带码
  的 warning；否则一次确定性失败会让 main 一直变红、Deploy 停发。调用方看 `image` 输出与构建 job 的摘要（没打出 tar 时
  发布 job 不运行）。PR 7 改回失败即失败。
- 签发前按 agent 的规则核对 manifest：tar 的每个文件都列出且摘要一致、列出的都在、T 的组件齐全。组件表读合同的
  `fixtures/target-cases.json`，Go 的 `TestTargetCases` 也拿 TargetComponents 比它，两边不会漂移。
- tar 名字按 agent 的规则：严格 UTF-8、无 Cc 控制字符（含 C1）、普通文件不以 `/` 结尾；`write` 写前也套用。
- 截止时间：推送 8 分钟，读回（拉取加 agent）5 分钟，每次请求与停顿前检查，单次请求至多等剩余时间，到点给
  `BUNDLE_IMAGE_DEADLINE` 或 `HOST_VERIFY_DEADLINE`；签发的 fetch 降到 60 秒，最坏 500 秒。
- job 超时 10、12、7 分钟（脚本上限加两分钟余量，测试核对）：CI 运行的结束、也就是 Deploy，最多多等 29 分钟，写进
  `docs/ci-cd.md`。
- Deploy 的形状判断由测试用 `bundle_image.manifest` 的真实字节核对（deploy-state 只在测试里依赖它）；多层都未压缩的
  服务镜像照常钉住；截断的回答（`http.client.HTTPException`）记为 `DEPLOY_IMAGE_UNREADABLE`。
- macOS 的 Bazel 沙箱 chmod 会丢 setuid 位：只在没留住时跳过该子用例。

## 待完成

- 推送分支，等 `CI gate`（含 `//tools/vps-bootstrap/host-bundle:check`）与分支的 `Clean VPS drill`，合入 PR #798。
- 合入前最后一个提交把本文件移到 `docs/history/handoff/`，另建一份 follow-up 跟踪下面的上线后检查。

## 合并顺序

在 PR 4（#787）之后；PR 6 与本 PR 无关。给 PR 7：`intent` job 把意图与令牌另作产物上传，由 deploy.yml 在
`vps-production` 里平台发布之后的收敛 job 读取并按构建 job 的摘要核对；`gh attestation verify` 核对镜像；按摘要拉，
同一序号出现第二个摘要按合同处理；去掉四处 `continue-on-error`，改测试、`docs/ci-cd.md` 与 `vps_host` 的 purpose。

## 实测证据

- macOS、Python 3.14（`uv run --locked`）：host-bundle 四个模块 41 个用例（真实 git 历史、替身 curl 与 agent、进程内
  registry 与 CDN、假时钟）、演练 host agent 17 个、`tools/deploy-state` 三个模块 75 个通过。
- ruff 0.17.7、mypy 2.4.1、工作流 lint（actionlint 1.7.12、ShellCheck、zizmor）、`handoff_check`、`doc_links` 通过；
  `.github/scripts` 的 vps_host、reconcile、workflows、workflow_sources、bazel_ci、private_lane、visibility 共 183 个通过。
- 本机构建的真实 agent 对脚本写的 tar 与意图跑 `verify`：意图被接受，停在令牌语法，输出形状正是 `host_verify.py` 读的。
- 没跑 Bazel、真实 OIDC、GHCR 推送与拉取、attestation 与在线 JWKS：由合入后 main 的运行证明。

## 上线后检查

main 上第一个运行了 `VPS bootstrap bundle` 的 CI（Newsletter 与平台镜像都发布时）里。这些 job 失败不让运行变红，
`vps_host` 虽登记为 `watch = "call"`，Home 也不读它，所以要看 job 本身：

- 打包步骤成功；`VPS bundle publish` 成功，`vps-bundle-<SHA>` 能匿名拉取，`gh attestation verify` 通过。
- `VPS host / Sign the host converge intent` 成功，`Verify the signed bundle` 的注解是 notice、码 `VERIFIED`；是 warning
  时带着注解与日志回来修（不挡发布，PR 7 之前修好）。
- 三个 job 都远在 10、12、7 分钟内结束；出现超时取消（不是带码的 warning）就回来查。
- 之后 Deploy 照常给 `platform` 钉上 `service-<SHA>` 的镜像，没有 `DEPLOY_IMAGE_UNVERIFIED platform`。
