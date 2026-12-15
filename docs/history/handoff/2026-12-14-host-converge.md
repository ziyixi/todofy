# 宿主组件收敛：A/B 之前的主机迁到槽位，K3s 与 connector 换成固定版本

Branch: claude/project-thread-299qaa-host-converge
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14
Area: platform, vps

## 已完成

1. **`tools/vps-bootstrap/converge.py`（新）。** owner 在 owner VPS bootstrap 会话里，用当前接受发布的 bundle 运行：
   `/usr/bin/python3 -E -s <bundle>/installer/converge.py --installed-bundle <原安装 bundle> --bundle <bundle>`。
   - 改动前的检查：root、原安装完成标记、profile 不变、脚本在 bundle 里、账本接受版本（还没有发布时只接受原安装 bundle；
     没打开过的账本没有 releases 表，也算没有发布），以及要替换的每个二进制和单元文件（含三个槽位单元）是原安装的、
     上次收敛的或本 bundle 的。其他一律停下待审，主机不变。要换 K3s 时还读节点的 kubelet 版本：固定版本比它旧或跳过
     小版本就停下待审（`CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`），因为 Kubernetes 不支持降级和跳级。已经收敛的主机
     回答 `already_converged`，什么都不改。
   - 下载主机缺的固定版本到私有工作目录，逐个核对 SHA-256；不符就停，主机不变。随后把可能改动的每个文件和 connector
     单元状态留一份原件，直到结束。
   - 先载入 bundle 的 observer AppArmor profile（旧版本时），再用全新安装同样的步骤（`cluster.py`）铺 A/B 布局和槽位单元
     （槽位单元经评审后覆盖）；connector 新连接先起来：目标槽位（A/B 之前的主机是 `a`；connector 较旧或槽位单元变了的
     A/B 主机是另一个槽位）用固定版本 `restart`，通过升级助手同样的健康检查（`/ready` 与至少两条隧道连接）之后，才改
     `active-slot`、停旧单元，并要求它单独仍健康；`.path` 单元变了就重启它；然后删掉单一单元文件。
   - connector 收敛的检查通过后才换 K3s：用前再核一次 SHA-256，单节点重启，等 API 和节点 Ready 且 kubelet 是固定版本。
     主机的 kubectl 就是 K3s 自带的 `k3s kubectl`，随 K3s 更新；`versions.json` 的 `kubectl` 不装到主机或任何地方
     （Bazel 的 kubectl 用 `MODULE.bazel` 自己的 pin），改它不会改变主机。
   - 成功后把现在运行的固定版本和三个槽位单元的 SHA-256 记在完成标记旁边（`personal-cloud-converge.json`），下次收敛
     也能替换它们（后续 bundle 改槽位单元时，已收敛的主机不会因此停下待审）。
   - 任一步失败、中断或会话断开：放回所有原件和单元状态，connector 先回（原单元先起，新槽位后停），回答 `rolled_back`。
     K3s 例外：新版本放到位之前（快照里先记下）的失败，K3s 从没动过；放到位之后就可能已经启动，Kubernetes 不支持降级，
     所以回滚不换回原 K3s，而是等节点在固定版本上 Ready，结果带 `"k3s": "kept_pinned"`；节点不 Ready 时回答 `failed`、
     `remaining` 有 `k3s.service`，由 owner 查看。回滚没完成时回答 `failed` 并保留原件，下次收敛拒绝，直到 `--rollback`
     放回。收敛完成后（写标记、删原件之前）不再响应挂断信号。
2. **共享步骤，不复制。** `cluster.py` 拆出 `unit_text`、`slot_files`、`slot_layout`、`slot_binary`、`activate_slot`、
   `slot_units`（收敛传 `replace=True`，全新安装照旧拒绝不同的文件）、`k3s_url`，全新安装和收敛都用它们；
   `binaries.py` 加 `connector_url`，`connector_preflight` 可接受调用方列出的旧版本；`observer_policy.py` 拆出 `load`
   并加 `unload`（回滚用；profile 没载入时不调用 parser，所以载入失败后回滚能删掉文件）；`recover.py` 拆出
   `transport_credential`。`install.py` 的拒绝不变。
3. **恢复认收敛后的固定版本。** `recover.py` 原来要求原安装与新 bundle 的 `versions.json` 完全相同；现在不同时，K3s 与
   connector 各自须是原安装的构建、新 bundle 的构建或收敛记录里的构建（见第 7 项；K3s 的原安装构建只在没有记录 K3s 时，
   或它也是 bundle 的固定版本时，见第 8、9 项），否则照旧 `RECOVERY_HOST_VERSION_REVIEW_REQUIRED`。恢复本身仍从不安装固定版本。
4. **测试。** `tools/vps-bootstrap/tests/test_converge.py`：在临时目录的合成主机、模拟 systemd 与 K3s 上跑收敛——A/B 之前的
   主机迁到 `a` 并换两个二进制、收敛结果与全新安装的布局逐字节相同、已收敛与全新 A/B 主机都是无改动、旧 connector 的
   A/B 主机经另一个槽位切换、后续 bundle 改了槽位单元时经另一个槽位换上（再下一次凭标记认出上次写的单元）及其回滚、
   K3s 之前每个有风险的步骤失败都回到原样且 K3s 从不重启（槽位起不来、不健康、单独时不健康、单一单元停不掉、`.path`
   起不来、下载后 K3s 文件被改、profile 载入失败（含原来没有 profile 文件的主机）、connector 检查不过、中断）、K3s
   放到位后的失败（重启失败、节点不 Ready、之后 connector 出错）都不降级 K3s 而其余回到原样、节点 Ready 后 `--rollback`
   完成并可用同一 bundle 再收敛、K3s 跳过小版本或降级以及读不到 kubelet 时改动前就停、SHA-256 不符时主机不变、陌生的
   二进制和单元停下待审、顺序（单一单元只在 `a` 健康之后停，K3s 在 connector 之后）、账本判定、标记让下一次收敛能替换
   上次的版本，以及恢复的版本判定。`test_observer_policy.py` 补 `unload` 只移除已载入的 profile；`test_binaries.py` 补
   `connector_preflight` 的旧版本参数。
5. **Clean VPS drill 加收敛一项。** `drill/pre_ab_host.py`：装好的主机改回 A/B 之前的形态（单一单元跑占位进程），
   槽位 `a` 用 drill drop-in 跑 mock connector（`mock_connector`）。三个 mock 让收敛在不同位置失败：永不就绪（第一次
   健康检查，单一单元还在跑）、`active-slot` 指向 `a` 后不再就绪（单独健康检查，单一单元已停用之后）、单一单元文件删掉
   后崩溃退出（connector 收敛检查；第 8 项之前是正常退出，见那里）；每次都要求 `rolled_back`、进度行显示失败位置，且受监视的文件与单元状态逐一不变。
   第二种 mock 再跑一次并在单独等待时 SIGKILL：下一次收敛须拒绝，`converge.py --rollback` 须回答 `rolled_back` 且主机
   不变。然后用健康的 mock 要求 `converged`，再跑一次要求 `already_converged` 且什么都没变；之后原有的 A/B 升级演练照常
   运行。drill 主机上 K3s 与 connector 已经是固定版本，所以 drill 只验证布局迁移；换二进制和 K3s 的回滚由单元测试覆盖。
   `drill/tests/test_drill.py` 离线核对它监视了收敛可能改动的每个路径（含收敛记录与工作目录）、mock 读的正是收敛写的
   `active-slot` 与单一单元路径、它的单一单元正是收敛接受的那份、结果与进度解析、`--rollback` 命令，以及每个 mock
   在升级助手的健康检查下于何处得到 OK 或 READY_NOT_200。
6. **文档。** `tools/vps-bootstrap/README.md`（新 `#converge` 一节）、`docs/rebuild.md`（新「宿主组件收敛」）、
   `fleet/README.md`、`docs/dependency-upgrades.md`、`docs/architecture.md`、`platform/systemd/README.md`、
   `platform/apparmor/README.md`、drill README，以及 Home 的提醒说明 `dashboard/web/src/lib/alert-guidance.ts`。
7. **评审后的修正（同一分支的后续提交）。**
   - K3s 二进制已到位却没重启（重启失败、或在写入与重启之间被打断/被杀）：`k3s_current` 同时要求节点 kubelet 是固定版本，
     所以这样的主机不算已收敛；回滚在节点没在固定版本上 Ready 时重启一次 `k3s.service`（`check=False`）再等，`--rollback`
     每次同样处理，所以修好后能完成。固定版本是唯一可以跑的构建，重启它是安全的。（第 8 项改掉了：一次就绪探测失败就重启，
     会重启已在固定版本上运行或正在启动的 K3s。）
   - `kept_pinned` 的回滚把留下的 K3s 构建记进收敛记录（`recover.CONVERGE_MARKER`，原来的 `converge.MARKER`），恢复按
     每个二进制分别核对（原安装、bundle 或记录的构建），之后用更新的 bundle 收敛也能替换它。
   - 收敛记录的格式检查：schema 1，必须有 `bundle_sha256`，其余是已知名字的任意子集；每个值是 64 位小写十六进制；未知名字
     忽略（以后的 bundle 删掉的单元）。
   - 要换 K3s 时，改动前要求主机的 `k3s.service` 和 `config.yaml` 是 bundle 渲染的那份（或固定节点地址之前的那一版），否则
     `CONVERGE_K3S_CONFIGURATION_REVIEW_REQUIRED`，主机不变；不换 K3s 时不读它们。
   - 快照留了 observer profile 原件时，每次回滚（含 `--rollback`）都重新载入它，不只是本次回滚改了文件时。
   - 信号窗口：工作目录在第一个 `try` 里创建；`originals kept` 的进度行移进第二个 `try`；回滚后删除原件的 `OSError` 不再
     盖住回滚的答案；收敛成功后先把要写的记录存进快照，再写记录，所以写记录前被打断的运行用 `--rollback` 只补写记录并回答
     `converged`（写记录失败时结果带 `"finish": "incomplete"`）。
   - Renovate：`kubectl` 一项改述为不装到任何地方；K3s 每个小版本单独提更新（`separateMultipleMinor`）；
     `docs/dependency-upgrades.md` 同步。
   - **没有做：** 把安装器源码与 AppArmor profile 加进 `//platform:release` 的闭包（让它们的改动自己产生 bundle）。那样每次
     安装器改动都会成对重新发布 Newsletter 与平台工作负载。owner 的路径（合并后手动触发一次 `-f app=platform`，下载
     `vps-bootstrap-<SHA>`，在 owner VPS bootstrap 会话里收敛）写在 follow-up `handoff/vps-host-ab-converge.md` 和
     `docs/rebuild.md` 里。
8. **第三次评审后的修正（同一分支的后续提交，评审的是第 7 项的最后两个提交）。**
   - 回滚何时重启 K3s：不再看一次就绪探测，而看 systemd 的 `InvocationID`。换 K3s 前记下 `k3s.service` 当前这次运行的
     ID（读不到就在换之前停下，`CONVERGE_K3S_INVOCATION_UNKNOWN`）；回滚只在 ID 没变（二进制换掉后 K3s 没再启动过，旧构建
     可能还在跑）或 K3s 没在运行时重启，其余只等它，所以慢的 API 回答或慢的启动不会让 K3s 被重启，每次 `--rollback`
     只是再等。评审建议用 `/proc/<MainPID>/exe` 的 inode 判断，没有采用：K3s 的入口会 re-exec 成数据目录里解出的
     `k3s-server`，主进程的 exe 从不指向 `/usr/local/bin/k3s`。
   - K3s 留在哪个构建由磁盘上的二进制决定，不再看原件副本，读不了也不再算作“留下”：是固定版本就留下并记录；是换之前的
     构建（快照新记的 `k3s_original`）说明写入没发生；两者都不是时 `remaining` 列出二进制路径待审，不记录也不重启。
     K3s 可能已启动之后，回滚不再放回或删除 K3s 二进制和收敛记录（记录在收敛成功前从不写入，所以它仍是运行之前的那份）。
   - 删除原件：回滚之后先删快照、再删其余；收敛成功之后快照最后删。删到一半被打断时 `--rollback` 仍走对的那一头
     （回滚后只剩没有快照的原件，只会被删掉；收敛后仍能补写记录）。
   - 第一次检查时 K3s 二进制已是固定版本、而 API 在期限内说不出节点：在改动前停下（`CONVERGE_CLUSTER_UNAVAILABLE`），
     不把已收敛的主机当成要重下载、重启 K3s 的主机。
   - connector 收敛的检查要求活动槽位和 `.path` 恰好是 `active`；退出后在 systemd 自动重启里（`activating`）的槽位不算。
   - 恢复：有收敛记录过的 K3s 构建时，不再接受原安装的 K3s 构建（Kubernetes 不支持降级）；只在 K3s 不是 bundle 的固定版本、
     或 connector 既不是 bundle 的也不是原安装的时才读收敛记录；收敛记录和完成标记一样必须是 root 的 0600 文件，否则
     `CONVERGE_MARKER_INVALID`。
   - Renovate：K3s 规则加 `groupName: null`（仓库里 0.x 小版本规则的做法），移出 "VPS host binaries" 组，每个小版本一个
     不与 host cloudflared 同组的 Dashboard 条目；没有用 Renovate 试运行（本地没有 Renovate，也没有授权下载它），真正的
     保护仍是收敛的 `CONVERGE_K3S_VERSION_SKEW_REVIEW_REQUIRED`。（当时写的理由有误，第 9 项更正。）
   - drill：槽位 `a` 的 drill drop-in 与槽位模板的 drill drop-in 同名，systemd 对 `a` 只读前者，所以 `a` 一直是
     `Type=notify`；mock 从不发就绪通知，`a` 停在 `activating (start)`。drop-in 现在自己写 `Type=simple`，再加
     `RestartSec=120`，让崩溃的 mock 在收敛检查时停在自动重启里。第三种 mock 原来 `exit 0`，`Restart=on-failure` 不重启它，
     收敛的检查也就没被考到；现在 `exit 1`。被杀的那次运行读输出有期限（`CONVERGE_TIMEOUT`），第一次健康检查一直不过时
     判 drill 失败而不是卡住。指纹加上属主、属组和链接目标，并监视 connector 单元在 `multi-user.target.wants` 里的链接。
   - 文档：owner 步骤补上 `$cloud_repo` 的出处、找这次运行 ID 与 SHA 的命令、等 `VPS bootstrap bundle` job 成功，以及要在
     下一次 Newsletter 或平台发布之前跑收敛；K3s 回滚的写法同步到 `tools/vps-bootstrap/README.md`、`docs/rebuild.md`、
     drill README 和 follow-up `handoff/vps-host-ab-converge.md`。新的两个错误码当时只写进了 follow-up，第 9 项补进
     README 与 `docs/rebuild.md`。
9. **第四次评审后的修正（同一分支的后续提交，评审的是第 8 项的五个提交）。**
   - K3s 的运行状态改成一次带返回码检查的 `systemctl show --property=InvocationID --property=ActiveState`
     （`converge.k3s_run`）。原来两次读取都忽略返回码，systemd 不回答时（总线超时）读成空 ID、不在运行，回滚就会重启一个
     已在固定版本上 Ready 的 K3s；现在读不到时 `k3s.service` 留在 `remaining` 待审，不重启。
   - 运行 ID 改在固定版本二进制写入之后读：之后的任何启动跑的都是固定版本。原来写入之前读，若旧构建恰在读与写之间重新
     启动、而本次运行的重启又没被 systemd 接下，每次回滚都看到新 ID 而不重启，主机停在磁盘上是固定版本、运行的是旧构建。
     写入之后、记下 ID 之前被切断的运行，快照里没有 ID，回滚就重启 K3s（磁盘上只有固定版本，安全）。写入之前读不到
     systemd 时仍在换 K3s 之前停下（`CONVERGE_K3S_INVOCATION_UNKNOWN`），K3s 不变。
   - 改动之后的 connector 检查：活动槽位或 `.path` 在 `activating`、`reloading` 时每秒再问，最多等槽位健康检查的时间
     （默认 30 秒），所以健康槽位恰好被 systemd 重启一次时不再把整个 connector 迁移回滚；改动之前的检查仍只问一次（把已
     收敛的主机误当未收敛，只会跑一遍不改变主机的步骤）。drill 的崩溃 mock `RestartSec=120`，仍超过这段等待。
   - drill：在无改动的那次收敛之前，用 bundle 里的 `converge.k3s_run`（与收敛同样的解释器和目录）在真实 systemd 上核对：
     K3s `active` 且有运行 ID，`daemon-reload` 后不变，重启 K3s 后变成新的；随后的无改动收敛也读到刚重启的 K3s。
     `pre_ab_converge` 一行多一个 `"k3s_invocation": "new_after_restart"`。被杀那次运行的输出改在 `finally` 里打印，drill
     在那一步失败时日志也有收敛自己的行。
   - 恢复：`recover.accepted_builds` 的说明与 README、`docs/rebuild.md` 改成与代码一致：原安装的 K3s 构建在没有记录 K3s
     时接受，或它也是该 bundle 的固定版本时接受（固定版本不读记录就接受，没有工具会把比记录旧的构建写回去）。
   - 文档：README 与 `docs/rebuild.md` 补上 `CONVERGE_K3S_INVOCATION_UNKNOWN` 与 `CONVERGE_MARKER_INVALID`；owner 找运行的
     命令改为列出自己最近三次手动运行并带 `createdAt`，选触发之后创建的那一次（`gh workflow run` 在 GitHub 登记运行之前就
     返回，`-L 1` 可能拿到上一次）。follow-up 的暂停写明组外的 K3s 条目同样不批准。
   - Renovate 的理由更正：组内的 `separateMultipleMinor` 同样按小版本拆分支（`minor-1.N-vps-host-binaries`），第 7 项的
     规则当时就让每个小版本各有条目；`groupName: null` 留着，让 K3s 的条目（`renovate/k3s-io-k3s-1.N.x`）与 host
     cloudflared 分开、可以单独暂停或批准。按 Renovate 源码（`branch-name.ts`、`bucket.ts`、默认 `branchTopic`、
     `mergeChildConfig`）核对，没有试运行。

## 实测证据

- 本地（Python 3.14.7，未用 Bazel）：`tools/vps-bootstrap/tests` 下全部单元测试通过（155 项，含 `test_converge` 27 项），
  `drill/tests/test_drill.py` 通过（11 项）；`ruff format --check`、`ruff check`（0.17.7）、`.github/scripts` 的
  `test_python_lint`、`test_python_types`（mypy 2.4.1）、`docs_audit`、`doc_links.py` 与 `handoff_check.py` 通过。
  第一轮另跑过 `tools/handoff` 的测试，改动的文档与 `alert-guidance.ts` 没有新增 Prettier 差异。Home 的 vitest 与
  Bazel 检查本地未跑，由 CI 覆盖。
- 有意改坏代码确认测试会失败：先停旧单元再做健康检查、回滚不恢复单元状态、用前不再核对 SHA-256、回滚换回原 K3s、
  换 K3s 前不检查 connector、槽位单元不覆盖、单元变了不换槽位、不做 K3s 版本检查、目标槽位用 `start`、`unload` 不看
  是否已载入、标记不记单元、`.path` 变了不重启，各自都被测试抓到。评审修正后又逐一核对：回滚不重启 K3s、`k3s_current`
  不看 kubelet、回滚不记录留下的 K3s、不检查 K3s 单元与配置、`--rollback` 不重载 profile、收敛后被打断不只补写记录、
  删除原件的错误盖住答案、恢复不认记录的构建或原安装的构建、回滚不认固定版本原件，各自都被测试抓到。
- Clean VPS drill（真实主机上的收敛、三处失败的回滚和被杀运行的 `--rollback`）只能在 CI 的 Ubuntu runner 上跑，本分支
  未在本地运行；它的离线部分（mock 在健康检查下的回答、路径与命令）在 `test_drill.py` 里跑过。分支 CI 上它两次失败：
  第一次评审的修正之后（`35ff15912`）`CONVERGE_DRILL_SLOT_A_NOT_RUNNING`，槽位 `a` 只带实例 drop-in、停在 `activating (start)`，
  而收敛却回答了 `converged`；第二次评审的修正之后（`79150506b`）前三项（永不就绪、单独时不就绪、被杀后 `--rollback`）通过，第三种
  mock 那次收敛回答 `converged`，`CONVERGE_DRILL_NOT_ROLLED_BACK_RETIRED`。两处原因与修正见第 8 项。
- 第三次评审之后（本地，Python 3.14.7，未用 Bazel）：`tools/vps-bootstrap/tests` 全部单元测试通过（167 项，含
  `test_converge` 32 项；`test_repair_gate` 要把 `newsletter/src` 放进 `PYTHONPATH`），`drill/tests/test_drill.py` 通过
  （12 项）；`ruff format --check`、`ruff check`（0.17.7）、`.github/scripts` 的 `test_python_lint`、`test_python_types`
  （mypy 2.4.1）通过。有意改坏代码确认新测试会失败：一次探测失败就重启 K3s、读不了也算留下 K3s、只看 `running` 而不看
  `active`、第一次检查不拒绝说不出节点的 API、回滚后快照最后删、回滚时放回收敛记录、记录了 K3s 仍接受原安装的 K3s、
  总是读收敛记录、不检查记录的属主与权限，以及 drill 的 drop-in 不写 `Type=simple`、第三种 mock `exit 0`、指纹不看属主、
  不看链接目标、不监视 `multi-user.target.wants`、被杀的那次运行读输出没有期限，各自都被测试抓到。
- 第 8 项推送后（含它的 `b4a9f7fa8`），分支 CI 的 Clean VPS drill 在真实主机上通过：`pre_ab_converge` 一行为
  `rolled_back` 下 `never`、`alone` 是 `CONVERGE_SLOT_READY_NOT_200`，`retired` 是 `CONVERGE_INCOMPLETE`，`cut_off`
  为 `rolled_back`，`converged` 为 `a`，`again` 为 `already_converged`。
- 第四次评审之后（本地，Python 3.14.7，未用 Bazel）：`tools/vps-bootstrap/tests` 全部单元测试通过（169 项，含
  `test_converge` 34 项；`test_repair_gate` 要把 `newsletter/src` 和 Router 客户端源码放进 `PYTHONPATH`），
  `drill/tests/test_drill.py` 通过（13 项）；`ruff format --check`、`ruff check`（0.17.7）、`.github/scripts` 的
  `test_python_lint`、`test_python_types`（mypy 2.4.1）、`docs_audit`、`doc_links.py` 与 `handoff_check.py` 通过。
  评审者的三个探针（读不到 systemd 时重启已 Ready 的 K3s、读 ID 与写二进制之间旧构建重新启动、K3s 之后槽位重启一次就
  回滚）在第 8 项的代码上复现过；有意改坏代码确认新测试会失败：读不到 systemd 时照旧重启、写入之前读 ID、没记下 ID 时
  不重启、改动之后不等重启中的槽位、改动之前也等，以及 drill 的输出不在 `finally` 里打印、重启后不要求新的运行 ID，
  各自都被测试抓到。
- 第 9 项推送后（分支头 `4fb8b5b30`），分支 CI 的 `CI gate` 与 Clean VPS drill 都通过，drill 的 `pre_ab_converge` 一行为
  `rolled_back` 下 `never`、`alone` 为 `CONVERGE_SLOT_READY_NOT_200`，`retired` 为 `CONVERGE_INCOMPLETE`，`cut_off` 为
  `rolled_back`，`converged` 为 `a`，`"k3s_invocation": "new_after_restart"`，`again` 为 `already_converged`。

## 上线后检查

- **生产主机还没有跑过收敛。** 合并只改变 bundle 里的安装器，而且不选中任何 VPS 发布，所以不会自己产生带它的 bundle；
  owner 在合并后手动触发一次平台发布，用它的 bundle 运行一次收敛，步骤与每种结果的含义见 follow-up
  `handoff/vps-host-ab-converge.md`。在那之前不批准 Renovate 的 "VPS host binaries" 组，也不批准组外单列的 K3s 条目；
  之后 K3s 一次最多升一个小版本。
- 分支与 main 的 Clean VPS drill 通过，日志里有 `pre_ab_converge` 一行（`rolled_back` 下三个错误码、`cut_off`、
  `converged`、`"k3s_invocation": "new_after_restart"`、`already_converged`）。分支上含第 9 项的提交已通过（见实测证据）；
  合并后看 main 的那次。
- Home 的 `host_component_outdated` 说明随 Home 发布更新。
