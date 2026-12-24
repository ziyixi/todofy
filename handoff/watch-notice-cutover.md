# Watch's notices move to 自动化

Branch: none
Status: follow-up
Updated: 2026-12-24
Area: flows, watch, dashboard
Check: owner: none; an agent deletes Watch's old path once a flow has made a real task

The plan is [flows/docs/design.md](../flows/docs/design.md), section 8. Both sides carry the same time T, 2026-12-24T07:00:00Z:
`start.from` in `page_changed.yaml` and `page_broken.yaml`, and `TOLD_BY_FLOWS_FROM` in `watch/worker/src/limits.ts`.

## Remaining

1. See one real change and one real failure from after T make one task each through the flows, and none from Watch. The
   owner's own watch was muted on 2026-12-24 and a muted watch never makes a task, so this needs an unmuted temporary
   watch, deleted afterwards with its tasks.
2. Then, once no failure from before T is open and Watch's last digest has left: delete Watch's path to Tasks
   (`watch/worker/src/tasks.ts`, that part of `notify.ts`, the binding, signals and documents) and its line in
   `dashboard/worker/src/registry-flows.ts`. The settings 紧急提醒 and 每日摘要进 Tasks become one (remind or not), and the
   step 通知 on Watch's first page, which counts Watch's own tasks only, says that 自动化 makes them.
