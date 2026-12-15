Branch: claude/project-thread-299qaa-bundle-publish
Status: in-progress
Updated: 2026-12-15
Area: platform, vps

# 发布 bundle 并签发意图（系列 PR 5）

`handoff/host-converge-github.md` 的 PR 5，在 PR 4（#787）合入后的 main 上。合入后，main 上构建 bundle 的 CI 多发布一个
镜像标签、签发一份意图并由 CI 自己读回；没有东西到主机，agent 仍未启用。任何一步都不要求谁在 VPS 上运行或查看什么。

## 已完成

- **共享包。** `bundle_tar.py` 从 `drill/` 移到 `tools/vps-bootstrap/host-bundle/`（演练与 CI 共用，不复制），加上
  `check`、`digest` 与打包命令。
- **package-vps** 把 bundle 打成一个 tar，另传产物 `vps-bundle-<sha>`（7 天），tar 的 SHA-256 与大小作 job 输出。
- **`VPS bundle publish`**（ci.yml，main）：`bundle_image.py` 只收摘要与大小等于构建 job 输出的 tar，作为唯一的未压缩层
  推成 platform 包的 `vps-bundle-<sha>`（入口 `/bundle/installer/host-agent`），再 attest；`image` 输出只在 attestation
  成功后才有。不用 Bazel 与 Docker。
- **`vps-host.yml`**（目前只有 `workflow_call`，`image` 非空时由 ci.yml 调用，带构建 job 的摘要与大小）：`intent` job
  （`host_intent.py`）核对后签发，输出 `intent` 与 `token`；`converge` job（`host_verify.py`）匿名拉标签，用 tar 里的
  agent 跑 `verify`，答复打成 notice 或 warning。
- **Deploy**：`desired.py` 拒绝 `service-<sha>` 背后 bundle 形状的镜像（`DEPLOY_IMAGE_UNVERIFIED`）。
- 工作流登记、CI 指标、测试、`docs/ci-cd.md`、合同与 README。

## 决定

owner 把细节交给实现者；以下已定。

- tar 在 package-vps 里从 Bazel 的输出打（目录产物会丢权限）；推送用标准库的 OCI 客户端（`docker push` 会重压缩层，
  oras、crane 要下载未钉住的工具）。config 与 manifest 不带时间，同一 tar 同一摘要。
- 发布 job 用自己的并发组 `vps-bundle-production`，CI 不加入 `vps-production`。
- 本 PR 不给 `vps-host.yml` 加自己的触发：设计里单独派发只跑收敛 job、重发守护进程存的意图，要等 PR 6、7 的 RPC。这是
  范围，不是不变量；加派发时 `intent` job 不得在派发本文件时运行（令牌的 `workflow_ref` 是本文件，策略拒绝），调用方
  仍只有 ci.yml。
- 只签构建 job 打的那份 tar：同一运行里任何 job 都能按名字替换产物，job 输出却只有产生它的 job 能写。发布与签发都先比对
  （`BUNDLE_IMAGE_NOT_PACKED`、`INTENT_BUNDLE_NOT_PACKED`），值经输入与 env 传，脚本校验格式。
- bundle 镜像与 platform 运行时镜像同包、同 provenance，`gh attestation verify` 分不出。Deploy 按形状拒绝：GET manifest，
  摘要自己算并核对，唯一一层是未压缩 tar 即拒。不比对 `vps-bundle-<sha>` 的摘要（能挪一个标签就能挪另一个）；不另开包
  （新包要 owner 设成公开）。
- 标签不挪：推送前 HEAD，已指向另一摘要就拒绝（`BUNDLE_IMAGE_TAG_TAKEN`）。之后派发的 CI 可能为同一提交打出不同的
  bundle（没构建某个独立镜像）；第一次的镜像与它的意图保持一致，后来那次只得 warning、不签意图。
- 凭据只发往 registry 自己的 scheme 与主机；重定向与上传 Location 降级即拒（`BUNDLE_IMAGE_LOCATION_REFUSED`）。
- USTAR 存不下的名字写前拒绝（`BUNDLE_TAR_ENTRY_PATH`）；失败的写入删掉半截文件，原有目标不碰。
- 签发脚本有界：本地 git 60 秒，fetch 90 秒、三次之间停 5 与 15 秒，curl 60 秒；`intent` job 15 分钟。
- `intent` 用 `environment: production`（令牌带该声明）；`converge` 用 `deployment: false`。签发前全部重查（main、完整
  历史、实时 tip 的第一父链、序号自己数、manifest、`sequence.json` 与策略字节）。令牌不屏蔽；请求令牌经 curl 标准输入。
- 失败语义：PR 7 之前没有消费者，`vps-bundle-publish` 与 `intent` 都 `continue-on-error`，失败是带码的 warning。否则一次
  确定性失败会让带 platform 变更的 main 运行一直变红，Deploy 只折叠成功的运行，所有应用停发，分支 CI 也拦不住。job 级
  `continue-on-error` 下 `needs.<job>.result` 仍算 success，所以调用方看 `image` 输出；`converge` 以 `!cancelled()` 运行，
  缺意图报 warning，总以 0 退出。PR 7 改回失败即失败。
- `converge` 用已提交的策略和在线 JWKS，层按摘要取，不调守护进程。合同 v1 冻结：脚本的码只在日志与注解里。

## 待完成

- 推送分支，等 `CI gate`（含 `//tools/vps-bootstrap/host-bundle:check`）与分支的 `Clean VPS drill`，开 PR，合入。
- 合入前最后一个提交把本文件移到 `docs/history/handoff/`，另建一份 follow-up 跟踪下面的上线后检查。

## 合并顺序

在 PR 4（#787）之后；PR 6 与本 PR 无关。给 PR 7：`intent` job 把意图与令牌另作产物上传，由 deploy.yml 在
`vps-production` 里平台发布之后的收敛 job 读取，并按构建 job 输出的摘要核对；用 `gh attestation verify` 核对镜像；按
摘要拉镜像，从不按标签，同一序号出现第二个摘要按合同处理；去掉两个 `continue-on-error`，改测试与 `docs/ci-cd.md`。

## 实测证据

- macOS、Python 3.14（`uv run --locked`）：`host-bundle/tests` 四个模块 35 个用例（真实 git 历史、替身 curl 与 agent、
  进程内 registry 与 CDN）与演练 host agent 测试 17 个通过；host-bundle 在 Python 3.12 上也通过；`tools/deploy-state`
  三个模块 73 个用例通过。
- ruff 0.17.7、mypy 2.4.1（改动的模块无新问题）、工作流 lint（actionlint 1.7.12、ShellCheck、zizmor）通过；
  `.github/scripts` 896 个用例只有 `test_private_release_workflow` 的 110 个失败，未改的 main 在本机同样如此（macOS）。
  `handoff_check`、`doc_links` 零问题；Go 未改，`gofmt`、`go vet`、`go test` 干净。
- 本机构建的真实 agent 对脚本写的 tar 与意图跑 `verify`：意图被接受，停在令牌语法，输出形状正是 `host_verify.py` 读的。
- 没跑 Bazel、真实 OIDC、GHCR 推送与拉取、attestation 与在线 JWKS：由合入后 main 的运行证明。

## 上线后检查

main 上第一个运行了 `VPS bootstrap bundle` 的 CI（Newsletter 与平台镜像都发布时）里。这两个 job 失败不让运行变红，要看
job 本身：

- `VPS bundle publish` 成功，`vps-bundle-<SHA>` 能匿名拉取，`gh attestation verify oci://<镜像>@<摘要> --repo <仓库>` 通过。
- `VPS host / Sign the host converge intent` 成功，`Verify the signed bundle` 的注解是 notice、码 `VERIFIED`；是 warning
  时带着注解与日志回来修（不挡发布，PR 7 之前修好）。
- 之后 Deploy 照常给 `platform` 钉上 `service-<SHA>` 的镜像，没有 `DEPLOY_IMAGE_UNVERIFIED platform`。
