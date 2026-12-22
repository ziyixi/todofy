# 请求追踪 in Home: time and conditions first, over everything kept

Branch: claude/project-thread-7spo8q
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

- **What**: the page 请求追踪 (`#/requests`) no longer lists one day at a time. One chart over the whole year kept chooses the
  time; the service, what it did, how long it took and the failed ones narrow it by a click; the requests stand below, a
  page at a time, and each opens as before. The address holds the choice. The rules are in
  [the design, §6.2](../../../dashboard/docs/design.md#62-requests).
- **Where**: `proto/traces/query/v2`, `proto/dashboard/ui/v1/requests.proto`, `traces/worker/src/count.ts`, `query.ts` and
  `store.ts`, `dashboard/worker/src/requests.ts`, `dashboard/web/src/views/RequestsView.tsx` with
  `components/RequestCharts.tsx`, `RequestList.tsx` and `RequestDetails.tsx`.
- **The store's tables**: version 2 adds `totals` (each archived day's requests by service, name, hour and duration band)
  and fills it from the days it already archived, whose requests are still there. It goes into the daily backup.
- **Order**: `traces.query.v1` is gone in the same change, as Home is its only caller. Home's release waits for the
  store's; in the minutes between the two the page says that the store does not answer, and every other page is unaffected.
- **Checked**: the store in workerd, the failure tests, the Worker's reader and the page on synthetic answers, `ui_check` at
  1440 and 390, and by eye at both widths: the first view, seven days, a service, a step, the failed ones and the window.
- **After release**: open the page live, choose 7 天 and 全部, one service and 失败, go one page back and open a line.
