# 主机 connector 升级桥：发布前与 root 握手，单调版本，静态 Go 助手

Branch: claude/project-thread-299qaa-upgrade-bridge
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: platform, vps

**生产未执行。** 生产主机仍是 A/B 之前的形态，还没跑过宿主组件收敛（`handoff/vps-host-ab-converge.md`；生产收敛改由
GitHub 经主机 agent 驱动，见 `handoff/host-converge-github.md`）。升级桥只在收敛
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

8. **候选只由新构建回答健康门。** 助手开始前先腾空目标槽位：它的单元还在跑（被打断的旧运行留下的候选）而活动槽位过得了
   一次健康门时先停掉它（第二轮改的，见第 15 项），否则答 `failed`/`TARGET_SLOT_RUNNING`、什么都不动；候选改用 `restart`
   启动，所以旧进程不能替新构建过门。合同的 `failed` 行与规则 4 写明，Go 测试用“进程记住启动时的二进制”的假主机证明。
9. **收敛与助手协调。** 助手在跑时收敛直接拒绝（`CONVERGE_UPGRADE_HELPER_RUNNING`，主机不变）；只读勘察回答
   `already_converged` 之外，勘察要改什么、下载和保留原件之前先停 `.path`、`reset-failed` 两个单元（解开启动上限），
   检查之后才起来的助手让收敛在保留任何东西之前拒绝，不在它底下放回文件，只把 `.path` 照原样启动（第一轮写的是停在
   换 connector 时、让收敛回滚，那个回滚正好会删改助手的文件；第二轮改的，见第 14 项）；把助手留下的 pending 运行置空
   （保留尝试次数与最近答复，否则下次运行会把收敛放好的槽位换回去），删掉槽位里的 `cloudflared.previous` 与
   `.cloudflared.download`；另一个槽位还在跑或已启用时停掉。这些文件都进 `changed_files`，失败时原样放回。`run.json` 的
   形状写进合同，新增 fixture `run-pending.json`、`run-settled.json`，Go 测试证明置空后的状态让下次运行什么都不动。
10. **恢复认可升级桥提交过的构建。** connector 既不是 bundle 的也不是安装时的，就读 root 的已提交历史
    （`state/committed.json`，root 所有、0600 才算），其中每个构建都可接受；不是 root 的 0600 文件或不合合同形状时不认任何
    构建。README 的 “Recovery boundaries” 写明。
11. **daemon 少催。** 同一请求最多重写两次（`MAX_NUDGES`），助手对读不了的请求或自己的状态答 `refused`/`failed`（不带
    `request_id`）时不再重写；重启后的 daemon 不再重写同一请求。一个请求最多启动助手三次（确认回写另算，见第 17 项），
    两个连续发布不超过单元的启动上限。超过上限时 `.path` 变 `failed`，此后发布不换 connector，在检查点约 90 s 后放行
    （第 16 项）；钉住的构建与活动槽位不同时 Fleet 的 `host_component_outdated` 才提示，相同时只有主机上看得出（第二轮
    改正了“下一次报告就提示”的说法）。恢复是收敛或 `systemctl reset-failed` 两个单元再启动 `.path`（README 与
    `prepare.py` 的注释写明）。
12. **演练不再撞启动上限。** 每个触发助手的用例开始前 `reset-failed`（同时清零启动计数）并确认 `.path` 在跑；新增第 7 项
    故意撞上限：上限内的启动都有答复，下一次被拒（`start-limit-hit`）、`.path` 变 `failed`、没有答复，`reset-failed`
    加启动 `.path` 后恢复。离线测试用带启动上限的假 systemd 跑这一项，并核对每个用例都从清零的计数开始。
13. **小项。** `prepare.py` 的命令行必须给 `--connector-upgrade`（库函数仍可不给，供测试）；
    `contracts/release-ledger-v1/README.md` 写明 `connector` 检查点不在 v1 的轨迹里及为什么不影响账本。

### 第二轮评审后的修正

14. **收敛在勘察之前就让助手安静（should）。** 上一轮只在换 connector 时停 `.path`，勘察、下载和保留原件期间它一直在跑：
    这期间被发布请求起来的助手会让收敛拒绝并走通用回滚，`put_back`/`remove` 改写或删掉助手的槽位二进制、`run.json`、
    遗留文件和 `active-slot`，`units_back` 还停掉它正在过健康门的候选；跑完的助手则让勘察结果过时。本轮在临时测试里复现
    了评审的情形（槽位 b 的二进制与 `run.json` 被删、槽位 b 被停，助手仍在跑）。现在先做只读勘察，已收敛就原样回答
    `already_converged`（什么都不动，`.path` 也不停）；否则先读 K3s 与观察器策略的只读拒绝，再建工作目录、记下 `.path`
    停之前的状态（快照里第一份记录就有它，任何回滚、含下载时被打断后的 `--rollback` 都照它重启），然后停 `.path`、
    `reset-failed` 两个单元、确认助手没在跑，之后才重新勘察要改什么、下载、保留原件。这之间起来的助手让收敛拒绝
    （`refused`，`.path` 照原样启动；启动不了则 `failed`，`remaining` 里是它），工作目录删掉，助手的文件与单元一概不碰。
    换 connector 时不再检查助手（`.path` 从那之前一直停着）。测试：助手在检查之后起来、已放好构建与 pending 运行时，
    它的文件、槽位 b 与助手都原样，只有 `.path` 停了又启动；下载时被打断后 `--rollback` 让 `.path` 回到在跑；校验和
    不符的拒绝只停过 `.path`（原来就在跑的再启动）。反证：旧代码下前一个测试失败（文件被删），快照不先记 `.path` 时
    6 个测试失败。README 第 1、3 步、`converge.py` 说明与 `docs/rebuild.md` 写明。
15. **目标槽位只在活动槽位健康时才停（nit）。** `vacate` 原来用 `Units.Active` 判断活动槽位在跑，而 `Restart=on-failure`
    下崩溃重启中的单元报 `activating`，也算在跑：这时停掉目标槽位，就停掉了唯一在服务的 connector，候选再过不了门就一个
    connector 都没有。现在活动槽位要过一次健康门（`Gate.Check` 为 OK）才停目标槽位，否则答 `failed`/
    `TARGET_SLOT_RUNNING`、什么都不动。假主机加了“进程什么都不答”的槽位，拒绝测试分活动槽位已停和崩溃重启两种；旧代码
    下崩溃重启的一种失败（它停掉了槽位 b）。合同的 `failed` 行与规则 4 改了措辞。
16. **助手不再回答时发布提前放行（nit）。** 撞了启动上限后 `.path` 停着，没有谁回答发布的请求，每次发布都在检查点等满
    540 s，直到 owner 收敛。现在两次催促用完、空闲的助手 30 s 后仍没回答（约在首次写入 90 s 后），或助手答复读不了请求
    文件 30 s 后，daemon 放行；重启后的 daemon 与正在跑的助手照旧等回答或 540 s。观察器只报槽位单元、不报 `.path`
    （`platform/src/personal_cloud/observer/systemd.py` 的 `UNIT_CANDIDATES`），所以 README 改写成：钉住的构建与活动槽位
    不同时 Fleet 的 `host_component_outdated` 才提示，相同时只有主机上看得出（助手状态仍是更早发布的请求，`systemctl
    is-failed` 答 `failed`）。没有改观察器（那要动它只许读列出单元的 AppArmor 配置和 Fleet 报告）。新 daemon 测试在旧代码下失败。
17. **启动上限的措辞（nit）。** 文档说 daemon 对一个发布的请求最多写三次，但确认回写也是一次写：助手已结束确认等待时它会
    再启动助手一次，那次只重发答复。上限其实是启动次数：一个请求最多启动助手三次（首次写入与两次催促，只有空闲的助手
    听得到）；确认回写在助手等确认时写，只在等待刚结束时再启动它，而这样的请求之前只启动过一次。合同规则 7、
    `connector.py`、`prepare.py` 的单元注释与 README 改了；新 daemon 测试核对回写不算催促、助手重发的答复让发布放行。
18. **小项。** 部署 README 第 6 步原说桥的目录出错时“放行”，实际是不 hold、等满 540 s，改正了。

### 冻结 v1 之前的补充

19. **共享主机锁。** `/var/lib/personal-cloud/host.lock`（root、0644、空文件）：安装、收敛、恢复缺它时创建；各方都只读打开
    （`O_RDONLY|O_NOFOLLOW|O_CLOEXEC`），`fstat` 核对是 root 的普通文件，`flock(LOCK_EX|LOCK_NB)`，谁都不等。助手整个运行
    持有它；锁被占或收敛的工作目录在时答 `refused`/`HOST_BUSY`（新 fixture `status-busy.json`），不读请求、不写历史与
    运行状态；锁文件不对答 `failed`/`HOST_LOCK_INVALID`。daemon 把 `HOST_BUSY` 当可重试，在原有两次催促内重写，不当作读不了
    的答复（`RETRYABLE`）。收敛整个运行（含 `--rollback`）持有它，被占时改动前拒绝（`CONVERGE_HOST_BUSY`），之后最多等 15 s
    让刚起来的助手退出，两边不互等。安装从输入核对完到完成标记、恢复在放回主机服务时持有它（`BOOTSTRAP_HOST_BUSY`、
    `RECOVERY_HOST_BUSY`）。助手单元的沙箱仍可只读打开它。合同规则 8；`--lock-fd` 不在 v1。
20. **收敛不越过已提交历史。** 收敛在改动之前用 helper 的同一规则核对自己的 connector pin：低于历史里最新的构建
    `CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED`，同版本不同摘要 `CONVERGE_CONNECTOR_SHA_CONFLICT_REVIEW_REQUIRED`；没有历史
    不受限，不是 root 的 0600 普通文件、超过 64 KiB 或不合合同形状时 `CONVERGE_CONNECTOR_HISTORY_INVALID`。共享向量
    `fixtures/history-cases.json`（46 例，见第 24 项）由 Go 的 `ParseHistory`/`Monotonic` 与 Python 的
    `parse_history`/`history_order` 各自回放。
21. **固定环境。** 助手只按绝对路径跑 `/usr/bin/systemctl`，环境只有 `PATH=/usr/sbin:/usr/bin:/sbin:/bin`；单元模板设同一
    `PATH`；`converge.py` 的 `main()` 先设这个 `PATH`，它自己的 `systemctl` 调用都用绝对路径（它经过的 observer profile 检查与
    子进程环境见第 25 项）。合同规则 9。
22. **演练。** `connector_bridge.py` 新增第 7、8 项：演练持锁时、以及收敛工作目录存在时请求答 `HOST_BUSY`，历史、运行状态、
    两个槽位不变，释放后同一请求照常答复；助手提交了更高的构建后，bundle 的收敛拒绝自己的 pin
    （`CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED`），收敛可能改的路径与单元状态都不变。阶段摘要行加 `host_busy` 与
    `converge_older_pin`；启动上限改为第 9 项。
23. **文档与交接。** 合同 README（新代码、规则 8 与 9、fixture）、`tools/vps-bootstrap/README.md`、`platform/systemd/README.md`、
    演练 README；`handoff/vps-host-ab-converge.md` 与 `handoff/connector-bridge-acceptance.md` 改写为由 GitHub 操作 VPS，
    新增 `handoff/host-converge-github.md`。

### 冻结前补充的评审

24. **版本按数字比较（should）。** `history_order` 判 `SHA_CONFLICT` 原来比较版本字符串，Go 的 `Monotonic` 按数字比较；
    两边的版本格式都允许补零，`2026.9.1` 与 `2026.9.01` 在 Go 是同一版本、在 Python 不是，收敛会放过助手会拒绝的 pin。
    改为比较 `version_key`。`history-cases.json` 加两例（补零的同版本另一摘要 `SHA_CONFLICT`，补零的同一构建放行），
    Go 与 Python 都回放；test_converge 加补零冲突的拒绝。
25. **收敛的子进程也用固定环境（should）。** 收敛自己设了 `PATH`，但子进程都经 `runner.command`，它另给
    `PATH=/usr/local/sbin:/usr/local/bin:...`；收敛在改动前（`reviewed`）和就地都会经过 `observer_policy` 按名字跑
    `systemctl`。现在 `runner.command` 给每个子进程的环境就是固定 `PATH` 加 `LANG`（安装与恢复共用它，它们按名字调用的
    `systemctl`、`ip`、`iptables`、`docker` 都不在 `/usr/local`；K3s 按绝对路径），`observer_policy` 按绝对路径跑
    `systemctl`。测试核对 `runner.command` 的环境、observer profile 检查的 argv，并扫描 `converge.py` 与 `observer_policy.py`
    里没有按名字的 `systemctl`。安装、恢复、`node_address`、`cluster` 等其余模块仍按名字调用 `systemctl`，经同一固定 `PATH`
    解析。
26. **历史缺失按助手的方式判断（nit）。** `committed_order` 原用 `Path.exists()`，任何 stat 错误都当作“没有历史”：`state`
    是普通文件或悬空链接时收敛放行，助手却答 `HISTORY_INVALID`。现在像助手的 `readSmall` 一样先 `O_DIRECTORY|O_NOFOLLOW`
    打开目录、再 `O_NOFOLLOW|O_NONBLOCK` 打开文件，只有 `ENOENT` 算没有历史，其余都是 `HISTORY_INVALID`；属主、模式、大小经
    同一描述符的 `fstat` 核对（`cluster.HISTORY_UID`，测试换成测试用户）。`parse_history` 也接住 `RecursionError`（主机的
    Python 3.12 在嵌套过深时抛它，Go 的解码器在 10000 层停下答 `HISTORY_INVALID`）。
27. **安装持锁的测试（should）。** 新测试用真实锁文件：安装建锁、从第一处改动到完成标记持锁、之后释放；锁被别人持有时
    在输入核对之后、第一处改动之前答 `BOOTSTRAP_HOST_BUSY`。反证：把 `install_host` 挪到 `with` 之外让它失败。
28. **`HOST_LOCK_INVALID` 不可重试（nit）。** 合同规则 7、8 与状态表写明：锁文件缺失或不是 root 的普通文件时助手答
    `failed`/`HOST_LOCK_INVALID`，daemon 当作读不了的答复，写入 30 s 后放行；锁由下一次安装、收敛或恢复重建，助手的沙箱
    写不了那里。daemon 测试核对不催促。
29. **演练（nit）。** 升级桥一项第 8 项先在演练持锁时跑一次 bundle 的收敛，要求 `CONVERGE_HOST_BUSY` 且主机不变，再跑旧
    pin 一例；阶段摘要行加 `converge_busy`。`HOST_BUSY` 的两次答复都要求助手单元的 `Result` 为 `success`（安静的拒绝，
    不留 failed 单元）。多一次被拒的收敛只需几秒，仍在演练的 90 分钟内。
30. **文档。** `docs/rebuild.md` 的收敛一节改为主机锁的行为（`CONVERGE_HOST_BUSY`、15 s 等待后的
    `CONVERGE_UPGRADE_HELPER_RUNNING`、三个历史拒绝码与 `HOST_LOCK_INVALID`，恢复与收敛建锁）；`handoff/host-converge-github.md`
    加设计要点（主机 agent 怎样第一次到位、意图怎样传到 root、`epoch` 与 `sequence` 防什么）。

## 实测证据

全部是本地检查，没有生产操作，没有跑 Bazel：

- 冻结前补充这一轮：connector-upgrade 的 `go test ./...`、`go vet ./...`、`gofmt -l`、`goclean` 通过；Python 3.14 下
  test_converge（48）、test_bootstrap（37）、test_recover（12）、test_connector_health（8）、test_binaries、test_node_address、
  test_observer_policy、test_drill（19）、platform deployment 的 connector（20）通过；`ruff check`、`ruff format --check`
  （0.17.7）、test_python_lint（等于台账）、改动文件的 mypy 2.4.1、`handoff_check.py` 通过。反证：去掉收敛的历史核对、
  15 s 等待或持锁，去掉助手对收敛工作目录的检查，各自让新测试失败。
- 第二轮评审后这一轮：`go test -count=1 -race`（connector-upgrade，含新的拒绝子测试）、`go vet`、shadow 与 nilness
  （x/tools v0.50.0）、`gofmt -l`、`goclean --mode all`、linux/amd64 静态构建通过；Python 3.14 下 test_converge（43）、
  test_recover（11）、test_bootstrap（36）、test_connector_health（6）、test_drill（17）、platform deployment 的
  connector（19）、release、convergence、reconcile、ops_commands、router、kubernetes、ownership 与 bootstrap 边界测试
  通过；`ruff format --check`、`ruff check`（0.17.7）、test_python_lint、test_python_types（mypy 2.4.1）、
  test_doc_references、test_audit_sources、test_rules_registry、test_lint_coverage、test_app_isolation、test_visibility、
  test_shared_code（本分支与它的基点计数相同）、docs_audit、`doc_links.py`、`handoff_check.py` 通过。这一轮没能导入
  test_codex_gateway（它要的 `deploy` 模块只在 Bazel 里有）和 `deployment_test_release_ledger_contract`（要 Bazel
  生成的 Lean 用例）。反证见第 14 到 16 项。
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

- **补强后的演练（2026-12-15，提交 bf4dbd08e）：** 真实 systemd 上的 `Clean VPS drill` 通过。升级桥一项的摘要行在原有结果
  （`switched b`、`unconfirmed rolled_back`、`health rolled_back_3_then_refused`、`newer a`、七种拒绝、`history 3`、启动上限
  `start-limit-hit` 后 `reset-failed` 恢复）之外新增 `host_busy {lock HOST_BUSY, converge_state HOST_BUSY, free ALREADY_ACTIVE}`、
  `converge_busy CONVERGE_HOST_BUSY`、`converge_older_pin CONVERGE_CONNECTOR_DOWNGRADE_REVIEW_REQUIRED`；其余收敛用例在
  主机的 Python 与子进程的固定 `PATH` 下照常跑完。
- 同 SHA 的 `CI gate`、`Clean VPS drill`（真实 systemd 上的升级桥一项，含第 9 项启动上限：确认 Ubuntu 24.04 的
  systemd 对已过上限的 `.path` 报 `failed`、服务的 `Result` 为 `start-limit-hit`）和 `Personal cloud reconcile` 通过。
- 生产要等收敛：先完成 `handoff/host-converge-github.md` 与 `handoff/vps-host-ab-converge.md`，再按
  `handoff/connector-bridge-acceptance.md` 验收；都不需要谁在 VPS 上动手。
