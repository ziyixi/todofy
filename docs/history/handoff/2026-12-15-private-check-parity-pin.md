# 私有子模块指针：一个私有应用的检查在非 ASCII 文本上与 Go 一致，隧道同步收紧

Branch: claude/project-thread-299qaa-derive-parity
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: private-lane

## 已完成

- 私有仓库的一组改动已合入私有 `main`：一个私有应用的 Python 检查在非 ASCII 文本上按 Go 求值器的规则读模式、折叠
  和判定名字边界，并配一份两种语言共用的用例；更正一份私有归档里没有依据的验收说法；收紧一项隧道同步的权限并给它的
  外部读取加有界重试。细节与证据只在私有仓库的 handoff 里。
- 本 PR 原本把 `private` gitlink 前移到这组改动的合并提交；在它合并之前，另一个 pin PR 已把 main 的 gitlink 移到一个
  更新、且包含这组改动的私有提交，所以合并 main 之后本 PR 的 gitlink 与 main 相同，只留下这份记录。gitlink 只向前移。

## 实测证据

- 本 PR 的分支 CI 曾在私有分支头上跑完全部私有检查（计划与 3 个测试分片都通过，只有“固定的私有提交须在私有 `main` 上”按预期
  失败）；私有 PR 随后 squash 合并。核对过 main 现在固定的私有提交以这次合并提交为祖先。

- 私有分支的检查在本机直接运行通过（Python 与 Go 测试、格式与类型检查）；Bazel 目标由本 PR 的分支 CI 运行。

## 上线后检查

- 这组改动随把 gitlink 移过它的那次 pin 发布，结果以那次 `Private lane` 与同 SHA 的对账为准；本 PR 不改 gitlink，不发布。私有侧需要 owner 或自然运行验收的事项记在私有仓库的 follow-up 里。
