# 主机 connector 升级桥：发布前与 root 握手，单调版本，静态 Go 助手

Branch: claude/project-thread-299qaa-upgrade-bridge
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps

**生产未执行。** 生产主机仍是 A/B 之前的形态，还没跑过宿主组件收敛（`handoff/vps-host-ab-converge.md`）。升级桥只在收敛
写下协议标记之后才工作：在那之前，daemon 在 `connector` 检查点读不到标记，直接放行，主机什么都不变。所以本分支合入、
新 platform-runtime 启动、reconcile 零漂移都**不是**升级桥的验收；验收是收敛之后第一次自然的 Renovate cloudflared 升级
（`handoff/connector-bridge-acceptance.md`）。

## 已完成

1. **合同 `contracts/connector-upgrade-v1`（新）。** 文件布局与属主、请求/状态/历史的字段、状态与代码、规则（发布前握手、
   单调版本、只按健康门回滚计数的尝试预算、保留上一个好的二进制、重放、中断续做、各项上限），以及规范字节的 fixture
   （两个请求、五种状态、历史、标记、健康门向量；摘要都是合成字符串的）。登记进 `contracts/README.md` 和审计 glob。
2. **root 的助手改成静态 Go 二进制（owner 决定 1）。** `tools/vps-bootstrap/connector-upgrade`：先续做中断的 pending
   运行；用 `openat`（`O_NOFOLLOW`）加 `fstat` 读请求，只收普通文件、一个链接、daemon 用户的、1 KiB 以内；已答过的
   `request_id` 原样重发；活动槽位已是该构建时答 `ALREADY_ACTIVE`；低于已提交版本 `DOWNGRADE`，同版本不同摘要
   `SHA_CONFLICT`，健康门回滚满三次 `ATTEMPTS_EXHAUSTED`；下载进非活动槽位并把原二进制留作 `cloudflared.previous`，
   过健康门、停旧槽位，发布 `pending`/`confirming` 与 root nonce，等 daemon 回写；确认才提交（单元、`active-slot`、
   兼容副本、历史），否则新连接先起地放回上一个槽位并还原目标槽位的二进制。内部截止 420 s。Bazel 静态 linux/amd64
   构建，`bootstrap_bundle` 规则把它作为必需输入交给 `prepare.py`，进 bundle 的 `installer/connector-upgrade`。
   `golang.org/x/sys` 从间接依赖改为直接依赖（`go.mod`、`MODULE.bazel` 的 `use_repo`）。
3. **单元模板。** `.path` 改看 `request/request.json`；服务直接执行静态助手（不再用主机 Python），
   `TimeoutStartSec=480`、`StartLimitIntervalSec=600`/`StartLimitBurst=6`、`ProtectSystem=strict` 等沙箱，
   只可写 connector 目录与 `status/`、`state/`。
4. **安装与收敛（`cluster.py`、`converge.py`、`recover.py`）。** 安装和收敛建好三个目录并设属主（`request/` 归 daemon
   用户 0700，`status/` root 加 daemon 组 0750，`state/` root 0700；kubelet 先建出的 root 0755 目录也改过来），放上助手、
   删掉旧的 Python 助手，`.path` 运行之后写 root 的已提交历史（钉住的构建）和协议标记。收敛认出旧的单元渲染：只有
   `.path` 和它的服务变了时只重启 `.path`，运行中的槽位不切换；槽位模板变了照旧经另一个槽位换。失败时标记、历史、
   旧助手一并放回。恢复把新检查点 `connector` 算作已激活，并接受主机上已是本 bundle 渲染的槽位单元。原
   `connector_upgrade.py` 只剩收敛用的健康门，改名 `connector_health.py`。
5. **daemon（`platform/src/personal_cloud/deployment`）。** `connector.py`（新）：请求身份是发布身份加钉住构建的 uuid5
   （重启后相同），同一请求沿用已有 nonce，内容不变不重写；看到 `pending`/`confirming` 之后、又收到一次已认证的机器请求
   （部署客户端经新 connector 的轮询）才回写 root nonce；助手空闲却没答本请求时 30 s 后重写一次。控制器在
   `unsuspend` 与 `finish` 之间加 `connector` 检查点，从不因它 hold 发布，助手答复或 540 s 后继续；`_hold` 把它算进
   恢复之后的检查点。路由在认证通过后记下时间。`platform-runtime.yaml` 加两个 `DirectoryOrCreate` hostPath：
   `request/` 读写、`status/` 只读，挂在 `/run/personal-cloud/connector-upgrade/`，从不挂 `state/`。
6. **演练。** `drill/connector_bridge.py`（新）替换原 A/B 升级演练：以 daemon 用户身份写请求，覆盖确认后切换、不确认回滚
   （保留上一个二进制、不计次）、健康门回滚三次后拒绝、更新的构建另有预算、降级、摘要冲突、重放、已是活动构建，以及
   root 所有、符号链接、FIFO、硬链接、超大的请求文件。版本都高于 bundle 的 pin。`vps-drill.yml` 的路径加上
   `go.mod`、`go.sum`。
7. **文档（HOST-10）。** `tools/vps-bootstrap/README.md`（新节“Connector upgrade bridge”）、`docs/rebuild.md`、
   `fleet/README.md`、`dashboard/web/src/lib/alert-guidance.ts` 的处理建议、`docs/dependency-upgrades.md`、
   `docs/architecture.md`、`platform/systemd/README.md`、部署 README（新检查点）、drill README、合同 README。

## 实测证据

全部是本地检查，没有生产操作，没有跑 Bazel：

- Go：`go test ./tools/vps-bootstrap/connector-upgrade/`（17 个测试，含与 fixture 逐字节比较）、`go vet`、shadow 与
  nilness 分析器、`gofmt -l`、`goclean`（体量规则）、linux/amd64 静态构建，均通过。
- Python（`uv run --only-group ci`，Python 3.14）：`tools/vps-bootstrap/tests` 的 test_converge、test_recover、
  test_bootstrap、test_connector_health；`drill/tests/test_drill`；`platform/tests` 的 deployment（release、convergence、
  router、reconcile、ops_commands、codex_gateway、connector）和 bootstrap 边界测试，均通过。`ruff format`/`ruff check`
  （0.17.7）通过；仓库的 python_lint、python_types（mypy 2.4.1，离线缓存里没有 pyyaml 与 protobuf 的类型桩）、
  lint_coverage、visibility、shared_code、app_isolation、doc_references、audit_sources、rules_registry 检查通过。
- 没跑：Bazel 构建与测试（含 nogo、bundle 规则、`deployment_test_release_ledger_contract` 要的 Lean 用例）、
  Clean VPS drill、`alert-guidance.ts` 的 Prettier 与 dashboard 测试。

## 上线后检查

- 同 SHA 的 `CI gate`、`Clean VPS drill`（真实 systemd 上的升级桥一项）和 `Personal cloud reconcile` 通过。
- 生产要等收敛：先完成 `handoff/vps-host-ab-converge.md`，再按 `handoff/connector-bridge-acceptance.md` 验收。
