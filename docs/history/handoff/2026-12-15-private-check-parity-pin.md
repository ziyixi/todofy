# 私有子模块指针：一个私有应用的检查在非 ASCII 文本上与 Go 一致，隧道同步收紧

Branch: claude/project-thread-299qaa-derive-parity
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: private-lane

## 已完成

- `private` gitlink 前移到私有仓库的一组改动：一个私有应用的 Python 检查在非 ASCII 文本上按 Go 求值器的规则读模式、折叠
  和判定名字边界，并配一份两种语言共用的用例；更正一份私有归档里没有依据的验收说法；收紧一项隧道同步的权限并给它的
  外部读取加有界重试。细节与证据只在私有仓库的 handoff 里。
- 这次前移也带上自上一次 pin 以来已合入私有 `main`、还没进父仓的私有提交。分支 CI 用私有分支的头；私有 PR 合并后，
  gitlink 改指它在私有 `main` 上的合并提交，再 squash 合并本 PR。其他移动同一 gitlink 的 pin PR 逐个落地，每个都只向前移。

## 实测证据

- 本 PR 的分支 CI 在私有分支头上跑完全部私有检查（计划与 3 个测试分片都通过，只有“固定的私有提交须在私有 `main` 上”按预期
  失败）；私有 PR 随后 squash 合并，gitlink 改指它的合并提交。

- 私有分支的检查在本机直接运行通过（Python 与 Go 测试、格式与类型检查）；Bazel 目标由本 PR 的分支 CI 运行。

## 上线后检查

- 这次 pin 改变 `@private//:release`，是一次完整的私有发布，经 `main` 之后的 `Private lane` 执行；结果以该次 lane 与同
  SHA 的对账为准。私有侧需要 owner 或自然运行验收的事项记在私有仓库的 follow-up 里。
