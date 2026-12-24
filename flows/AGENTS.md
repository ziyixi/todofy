# 自动化

先读 [README](README.md) 和[设计](docs/design.md)。根目录 AGENTS.md 的约束继续适用。

- 流程由 `definitions/*.yaml` 定义。只允许节点目录列出的方法。外部正文不能选择地址、工具或执行条件。
- 页面不编辑流程。程序和助理遵循各自的授权，不能从一个页面链接自动开始下一次运行。
- 测试只用合成绑定和数据。验收用 `bazel test //tools/flows:check //flows:check`，不启动真实流程。
- 变更通知要等这里和监视服务约定同一切换时刻。切换并验证前保留原有通知路径，两条监视流程保持 `trial: true`，不真的建任务。
