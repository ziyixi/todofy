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

### 评审后的修正

8. **候选只由新构建回答健康门。** 助手开始前先腾空目标槽位：它的单元还在跑（被打断的旧运行留下的候选）而活动槽位也在跑时
   先停掉它，活动槽位没跑时答 `failed`/`TARGET_SLOT_RUNNING`、什么都不动；候选改用 `restart` 启动，所以旧进程不能替新
   构建过门。合同的 `failed` 行与规则 4 写明，Go 测试用“进程记住启动时的二进制”的假主机证明。
9. **收敛与助手协调。** 助手在跑时收敛直接拒绝（`CONVERGE_UPGRADE_HELPER_RUNNING`，主机不变）；动 connector 前先停
   `.path`、`reset-failed` 两个单元（解开启动上限），检查之后才起来的助手让这次收敛回滚；把助手留下的 pending 运行置空
   （保留尝试次数与最近答复，否则下次运行会把收敛放好的槽位换回去），删掉槽位里的 `cloudflared.previous` 与
   `.cloudflared.download`；另一个槽位还在跑或已启用时停掉。这些文件都进 `changed_files`，失败时原样放回。`run.json` 的
   形状写进合同，新增 fixture `run-pending.json`、`run-settled.json`，Go 测试证明置空后的状态让下次运行什么都不动。
10. **恢复认可升级桥提交过的构建。** connector 既不是 bundle 的也不是安装时的，就读 root 的已提交历史
    （`state/committed.json`，root 所有、0600 才算），其中每个构建都可接受；不是 root 的 0600 文件或不合合同形状时不认任何
    构建。README 的 “Recovery boundaries” 写明。
11. **daemon 少催。** 同一请求最多重写两次（`MAX_NUDGES`），助手对读不了的请求或自己的状态答 `refused`/`failed`（不带
    `request_id`）时不再重写；重启后的 daemon 不再重写同一请求。两个连续发布最多启动助手六次，不超过单元的启动上限。
    超过上限时 `.path` 变 `failed`，此后发布不换 connector，Fleet 的 `host_component_outdated` 在下一次报告时提示；
    恢复是收敛或 `systemctl reset-failed` 两个单元再启动 `.path`（README 与 `prepare.py` 的注释写明）。
12. **演练不再撞启动上限。** 每个触发助手的用例开始前 `reset-failed`（同时清零启动计数）并确认 `.path` 在跑；新增第 7 项
    故意撞上限：上限内的启动都有答复，下一次被拒（`start-limit-hit`）、`.path` 变 `failed`、没有答复，`reset-failed`
    加启动 `.path` 后恢复。离线测试用带启动上限的假 systemd 跑这一项，并核对每个用例都从清零的计数开始。
13. **小项。** `prepare.py` 的命令行必须给 `--connector-upgrade`（库函数仍可不给，供测试）；
    `contracts/release-ledger-v1/README.md` 写明 `connector` 检查点不在 v1 的轨迹里及为什么不影响账本。

## 实测证据

全部是本地检查，没有生产操作，没有跑 Bazel：

- 评审后这一轮：`go test -count=1 ./tools/vps-bootstrap/connector-upgrade/`、`go vet`（含 shadow 与 nilness）、
  `gofmt -l`、`goclean --mode all`、linux/amd64 静态构建通过；Python 3.14 下 test_converge（41）、test_recover（11）、
  test_bootstrap（36）、test_connector_health（6）、test_drill（17）、platform deployment 的 connector（17）、release、
  router、convergence、reconcile、ops_commands、codex_gateway 通过；`ruff format --check`、`ruff check`（0.17.7）、
  `test_python_lint`（53，等于台账）、`test_python_types`（0）、test_doc_references、test_audit_sources、
  test_rules_registry、test_lint_coverage、test_app_isolation、docs_audit、`handoff_check.py`、`doc_links.py` 通过。
  新测试都做过反证：去掉对应修正（腾空目标槽位与 `restart`、置空 pending 运行、助手在跑时拒绝、停另一个槽位、认可
  已提交历史、重写次数上限、读不了时不重写、重启后不重写、演练两处 `reset-failed`、命令行必需参数）各自让新测试失败。
- Go：`go test ./tools/vps-bootstrap/connector-upgrade/`（17 个测试，含与 fixture 逐字节比较）、`go vet`、shadow 与
  nilness 分析器、`gofmt -l`、`goclean`（体量规则）、linux/amd64 静态构建，均通过。
- Python（`uv run --only-group ci`，Python 3.14）：`tools/vps-bootstrap/tests` 的 test_converge、test_recover、
  test_bootstrap、test_connector_health；`drill/tests/test_drill`；`platform/tests` 的 deployment（release、convergence、
  router、reconcile、ops_commands、codex_gateway、connector）和 bootstrap 边界测试，均通过。`ruff format`/`ruff check`
  （0.17.7）通过；仓库的 python_lint、python_types（mypy 2.4.1，离线缓存里没有 pyyaml 与 protobuf 的类型桩）、
  lint_coverage、visibility、shared_code、app_isolation、doc_references、audit_sources、rules_registry 检查通过。
- 没跑：Bazel 构建与测试（含 nogo、bundle 规则、`deployment_test_release_ledger_contract` 要的 Lean 用例）、
  Clean VPS drill（真实 systemd 上的启动上限一项也只在那里跑）、`alert-guidance.ts` 的 Prettier 与 dashboard 测试。

## 上线后检查

- 同 SHA 的 `CI gate`、`Clean VPS drill`（真实 systemd 上的升级桥一项，含第 7 项启动上限：确认 Ubuntu 24.04 的
  systemd 对已过上限的 `.path` 报 `failed`、服务的 `Result` 为 `start-limit-hit`）和 `Personal cloud reconcile` 通过。
- 生产要等收敛：先完成 `handoff/vps-host-ab-converge.md`，再按 `handoff/connector-bridge-acceptance.md` 验收。
