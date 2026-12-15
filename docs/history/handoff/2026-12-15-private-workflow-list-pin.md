# 私有子模块指针：私有仓库的工作流也按父仓库的工作流列表检查

Branch: claude/project-thread-hzxy75
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15
Area: ci

## 已完成

- 私有仓库加了一个检查：父仓库 `config/github-workflows.toml` 必须列出私有仓库 `.github/workflows/` 里的每个文件，
  定时与文件里的 cron 一字不差（规则 WORKFLOW）。它直接调用父仓库的同一份检查（`//.github/scripts:github_workflows_lib`，
  已随上一个 PR 进入 main）。私有仓库以后新增、删除或改定时的工作流，先改父仓库的列表，再前移 pin。
- 本 PR 只把 `private` gitlink 前移到这次改动；细节只在私有仓库的 handoff 里。

## 实测证据

- 该检查在本机绕过 Bazel 对着父仓库的列表运行通过；Ruff 检查与格式通过。Bazel 目标由本 PR 的私有检查运行。

## 上线后检查

- 无：只加检查，不发布任何应用。
