# Archive the handoff in the push that finishes the work

Branch: claude/project-thread-x90q4s
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ci

## Done

- AGENTS.md 与 HANDOFF.md：工作做完时，handoff 的归档随最后一次推送一起提交，不为归档单独再推一次、多等一轮 CI；
  CI 红了修完再推，归档保留。规则本身（合并前最后一个提交归档）不变。
- 本文件即按此做法：与改动同一次推送归档。

## Evidence

- 上一个合并规则的 PR 单独推了一次归档提交，又等了一整轮分支 CI（约 20 分钟）才合并。
