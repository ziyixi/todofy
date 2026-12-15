Branch: claude/project-thread-299qaa-bundle-publish
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

# 发布 bundle 并签发意图（系列 PR 5）

`handoff/host-converge-github.md` 的 PR 5，在 PR 4（#787）合入后的 main 上。合入后，main 上构建 bundle 的 CI 多发布一个
镜像标签、签发一份意图并由 CI 自己读回；没有东西到主机，agent 仍未启用。任何一步都不要求谁在 VPS 上运行或查看什么。

## 已完成

- **共享包。** `bundle_tar.py` 从 `drill/` 移到 `tools/vps-bootstrap/host-bundle/`（演练与 CI 两个使用者，不复制），
  加上 `check`（只收 `write` 写得出的 tar，含结尾的零块）、`digest` 和打包命令；演练从那里导入，测试共用一份基础 bundle。
- **package-vps** 把拷出的 bundle 打成一个 tar，另传产物 `vps-bundle-<sha>`（7 天）；30 天的目录产物不变。
- **`VPS bundle publish`**（ci.yml，main，`vps-bootstrap-bundle` 之后）：`bundle_image.py` 把这个 tar 作为唯一的未压缩层
  推成 platform 包的 `vps-bundle-<sha>`（入口 `/bundle/installer/host-agent`），再用钉住的
  `attest-build-provenance` 为摘要做 attestation。不用 Bazel 与 Docker。
- **`vps-host.yml`**（只有 `workflow_call`，由 ci.yml 的 `vps-host` 调用）：`intent` job（`host_intent.py`）核对后签发
  意图，输出 `intent` 与 `token`；`converge` job（`host_verify.py`）匿名拉标签、用拉到的 tar 里的 agent 跑 `verify`，
  答复打成 notice 或 warning。
- 工作流登记（`watch = "call"`，Home 的副本不变）、CI 指标归类、工作流与脚本测试、`docs/ci-cd.md`、合同与两份 README。

## 决定

owner 把细节交给实现者；以下已定。

- 分支直接建在 main 上：PR 4 已经 squash 合入，差异只含本 PR。
- tar 在 package-vps 里从 Bazel 的输出打：上传目录产物会丢文件权限。单独一个单文件产物，目录产物不动。
- 推送用标准库的 OCI 客户端：`docker push` 会重新压缩层，摘要不再是 tar 的；oras、crane 要下载仓库里没有钉住的工具。
  config 与 manifest 不带时间与注解，同一个 tar 总得到同一个摘要，重跑只是再推一次同样的镜像。
- 发布 job 用自己的并发组 `vps-bundle-production`：`vps-production` 只留一个排队项，CI 不加入它（ci.yml 里仍没有 VPS 发布 job）。
- `vps-host.yml` 不加 `workflow_dispatch`：直接派发的令牌 `workflow_ref` 是它自己，策略要的是 ci.yml。
- `intent` job 用普通的 `environment: production`，确保令牌带 `environment` 声明；`converge` 用 `deployment: false`，
  不产生部署记录。
- 签发前全部重查，不信构建 job：在 main 上、检出就是本提交且有完整历史、在 main 实时 tip 的第一父链上（fetch 重试 3
  次），序号自己数；tar 由 `check` 读回，manifest 的提交、`sequence.json` 与 bundle 里的策略字节都要对上已提交的生产策略。
- 令牌不屏蔽（它只证明这一份意图，要作 job 输出）；GitHub 给 job 的请求令牌经 curl 的标准输入传，不上命令行。签发脚本
  只核对 `aud`，其余声明由 agent 核对。演练的签发照旧屏蔽。
- 失败语义：发布或签发失败让这次运行失败，与镜像发布一致（签发的检查与 package-vps 已有的相同，新增的依赖只有 GHCR
  与令牌服务，attestation 本来就依赖它们）；Deploy 只折叠成功的运行。`converge` 设 `continue-on-error` 且总以 0 退出。
- `converge` 用已提交的策略（不用 bundle 带的那份）和在线 JWKS；标签的 manifest 必须正好是该摘要与大小的镜像，层按
  摘要取；不调守护进程。
- 合同 v1 冻结，不加码：脚本自己的码（`INTENT_*`、`BUNDLE_IMAGE_*`、`HOST_VERIFY_*`）只出现在日志与注解里。

## 待完成

- 推送分支，等 `CI gate`（含 `//tools/vps-bootstrap/host-bundle:check`）与分支的 `Clean VPS drill`，开 PR，合入。
- 合入前最后一个提交把本文件移到 `docs/history/handoff/`，另建一份 follow-up 跟踪下面的上线后检查。

## 合并顺序

在 PR 4（#787）之后。PR 6（守护进程 RPC）与本 PR 无关。PR 7 消费意图与镜像：建议 `intent` job 把意图与令牌另作
产物上传，由 deploy.yml 在 `vps-production` 里、平台发布之后的收敛 job 读取（令牌不按时间失效），并在那里用
`gh attestation verify` 核对镜像，做法同 `tools/deploy-state/desired.py`。

## 实测证据

- macOS、Python 3.14（`uv run --locked`）：`host-bundle/tests` 四个模块（29 个用例：真实 git 历史与裸 origin、替身 curl
  与 agent、进程内的 registry 与 CDN）与演练测试通过；同一组在 Python 3.12（runner 的 python3）上也通过。
- ruff 0.17.7 检查与格式、mypy 2.4.1、工作流 lint（actionlint 1.7.12、ShellCheck、zizmor）、CI 指标与 Markdown 审计
  通过；`.github/scripts` 整套 896 个用例只有 `test_private_release_workflow` 的 110 个失败，未改的 main 在本机同样失败
  110 个（macOS 环境，与本 PR 无关）。`handoff_check`、`doc_links` 零问题；Go 未改，`gofmt`、`go vet`、`go test` 干净。
- 本机构建的真实 agent 对这些脚本写的 tar 与意图跑 `verify`：意图被接受（audience、epoch、序号都读出），停在令牌语法，
  输出的一行正是 `host_verify.py` 读的形状。
- 本机没有跑 Bazel、真实 OIDC 令牌、GHCR 推送与匿名拉取、attestation 和在线 JWKS 下的 `verify`：由合入后 main 的运行证明。

## 上线后检查

main 上第一个运行了 `VPS bootstrap bundle` job 的 CI（只在 Newsletter 与平台镜像都发布时运行）里：

- `VPS bundle publish` 成功，标签 `vps-bundle-<SHA>` 能匿名拉取，`gh attestation verify oci://<镜像>@<摘要> --repo
  <仓库>` 通过。
- `VPS host / Sign the host converge intent` 成功；`VPS host / Verify the signed bundle` 的注解是 notice，码为 `VERIFIED`。
  是 warning 时带着注解与 job 日志回来修；这不挡发布，但 PR 7 之前要修好。
