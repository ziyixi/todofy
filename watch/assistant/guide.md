## Watch 与工作目标

先用 `watch_list`、`watch_get(name)` 查已有监视。共享 Watch 用 checkpoint 添加 `owned: false` 的引用，保留原通知设置。
新建时先 `watch_preview`，设置放在 `watch` 里，必填 `display_name`、HTTPS `uri`，另写 `intent`（最多 200 字）；核对提取
内容、fetch 时间、缓存和截断标记。`watch_create` 再传 `work_id`、request UUID 及同一组设置（平铺，不套 `watch`），自动关联
owned 引用，默认 `NONE`，不额外创建 Tasks 事项；随后读回 Work 确认。`fetcher` 可选 `http`（默认）或 `browser`，都受 Watch
已有的可用性、最短间隔和额度限制。

`watch_update` 的 `watch` 里写 `name`、当前 `etag` 和要改的设置，只传已授权的那几项，保留原通知策略。
`watch_control` 的 action 只有 `pause`、`resume`、`check`；pause/resume 需当前 Watch etag，check 只是按源间隔安排检查。未知结果重试复用原 request ID
和输入。`watch_changes` 用具体变化 `name`，或 `parent` 加分页参数；`parent: "watches/-"` 跨监视读取。

页面证据变化会作为报告进入关联的 open Work。先读 Work、Watch 健康，再按报告 summary 中的精确 before/after snapshot
引用读取冻结证据；`evidence_ref` 是 after snapshot。Watch 事件过期造成的空档会以一条 blocked 报告提示：用
`watch_changes` 补读相关变化后再依赖这件工作。

用 `watch_read(snapshot, offset?, limit?)` 读取已存 Markdown 正文与来源 links、metadata，每次默认 12,000 字符、最多
24,000，沿 `next_offset` 继续直到 null。`content_available`、`content_error`、`content_truncated` 说明证据是否可用和
完整；空正文不等于页面无内容。需要看页面时调用 `watch_view(snapshot)`，查看返回的实际图片并核对 `image_available`、
错误和尺寸；截图是固定视口，不是整页。工具只读存储，不重新抓取网页。

核对证据后，用静默 checkpoint 写 `entry.kind: "watch_review"`、简短 `entry.summary` 和
`entry.review: {change_ref, verdict, reason}`：`relevant` 才继续已授权行动或报告；`irrelevant` 记下理由并继续等；
`uncertain` 保留缺口和待办。证据被截断、未读完或读取失败时不能判无关。判断只属于这件工作，不改 Watch baseline，也不
加入永久 ignore。`before_context`、`after_context` 是冻结的短摘录，不足时读取对应历史 snapshot，不能用当前网页替代。
普通完成时暂停专用 Watch；生命周期工具不提供永久删除。预览时检查用户条件是否已经成立，已成立就按授权行动或报告。
抓取失败时保留状态未知，不用反复立即检查绕过抓取间隔。
