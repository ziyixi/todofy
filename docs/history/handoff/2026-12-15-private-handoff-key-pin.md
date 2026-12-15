# 私有子模块指针：交接收件人密钥只在金库里生成、验证与解密

Branch: claude/project-thread-299qaa-handoff-key
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: private-lane, infra

## 已完成

- `private` gitlink 前移到私有仓库的一组 owner 本机工具改动：交接收件人密钥由私有恢复工具生成并直接存进金库，公钥写进
  `production` 环境变量 `VPS_BOOTSTRAP_CERT`，私钥不落盘、不进参数、环境变量或日志；导出可以在内存里验证，或解密到一个
  新建的 0600 文件。它用的是已合并的 `hpke-tool keygen --priv -` 与 `public --priv -`
  （[2026-12-14-hpke-key-off-disk](2026-12-14-hpke-key-off-disk.md)）。命令与步骤只在私有仓库的 runbook 里。
- 这次前移也带上自上一次 pin 以来已合入私有 `main`、还没进父仓的私有提交。私有 PR 合并后，gitlink 改指它在私有 `main`
  上的合并提交，再 squash 合并本 PR；其他移动同一 gitlink 的 pin PR 逐个落地，每个都只向前移。

## 实测证据

- 私有分支的测试在本机直接运行通过（外部程序全部用假实现）；Bazel 目标由本 PR 的分支 CI 运行。
- 本 PR 的分支 CI 在私有分支头上跑完全部私有检查（计划、3 个测试分片都通过，只有“固定的私有提交须在私有 `main` 上”按预期
  失败）；私有 PR 随后 squash 合并，gitlink 改指它的合并提交。

## 上线后检查

- 只改 owner 本机工具，不发布任何东西。owner 按私有 runbook 轮换一次收件人密钥之后，一次不改动资源、带
  `export_recipient_sha256` 的 Infra apply 导出成功并能解密，即完成 `handoff/hpke-recipient-rotation.md`。
