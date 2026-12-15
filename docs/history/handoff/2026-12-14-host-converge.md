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
3. **恢复认收敛后的固定版本。** `recover.py` 原来要求原安装与新 bundle 的 `versions.json` 完全相同；现在不同时只要主机的
   K3s 与 connector 已经是新 bundle 的固定版本（收敛之后）就接受，否则照旧 `RECOVERY_HOST_VERSION_REVIEW_REQUIRED`。
   恢复本身仍从不安装固定版本。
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
   槽位 `a` 用 drill drop-in 跑 mock connector；先用永不就绪的 mock 要求 `rolled_back` 且受监视的文件与单元状态逐一不变，
   再用健康的 mock 要求 `converged`，再跑一次要求 `already_converged` 且什么都没变；之后原有的 A/B 升级演练照常运行。
   drill 主机上 K3s 与 connector 已经是固定版本，所以 drill 只验证布局迁移；换二进制由单元测试覆盖。
   `drill/tests/test_drill.py` 离线核对它监视了收敛可能改动的每个路径、它的单一单元正是收敛接受的那份、结果解析，
   以及两个 mock 在升级助手的健康检查下分别得到 OK 与 READY_NOT_200。
6. **文档。** `tools/vps-bootstrap/README.md`（新 `#converge` 一节）、`docs/rebuild.md`（新「宿主组件收敛」）、
   `fleet/README.md`、`docs/dependency-upgrades.md`、`docs/architecture.md`、`platform/systemd/README.md`、
   `platform/apparmor/README.md`、drill README，以及 Home 的提醒说明 `dashboard/web/src/lib/alert-guidance.ts`。

## 实测证据

- 本地（Python 3.14.7，未用 Bazel）：`tools/vps-bootstrap/tests` 下全部单元测试通过（含 `test_converge` 19 项），
  `drill/tests/test_drill.py` 通过；`ruff format --check`、`ruff check`、`.github/scripts` 的 `test_python_lint`、
  `test_python_types`（mypy 2.4.1）、`docs_audit`、`doc_links.py`、`tools/handoff` 的测试与 `handoff_check.py` 通过；
  改动的文档与 `alert-guidance.ts` 没有新增 Prettier 差异。Home 的 vitest 与 Bazel 检查本地未跑，由 CI 覆盖。
- 有意改坏代码确认测试会失败：先停旧单元再做健康检查、回滚不恢复单元状态、用前不再核对 SHA-256、回滚换回原 K3s、
  换 K3s 前不检查 connector、槽位单元不覆盖、单元变了不换槽位、不做 K3s 版本检查、目标槽位用 `start`、`unload` 不看
  是否已载入、标记不记单元、`.path` 变了不重启，各自都被测试抓到。
- Clean VPS drill（真实主机上的收敛与回滚）只能在 CI 的 Ubuntu runner 上跑，本分支未在本地运行。

## 上线后检查

- **生产主机还没有跑过收敛。** 合并只改变 bundle 里的安装器；主机要等 owner 用合并后第一次平台发布的 bundle 运行一次，
  见 follow-up `handoff/vps-host-ab-converge.md`。在那之前不批准 Renovate 的 "VPS host binaries" 组；之后 K3s 一次最多
  升一个小版本。
- 分支与 main 的 Clean VPS drill 通过，日志里有 `pre_ab_converge` 一行（`rolled_back`、`converged`、`already_converged`）。
- Home 的 `host_component_outdated` 说明随 Home 发布更新。
