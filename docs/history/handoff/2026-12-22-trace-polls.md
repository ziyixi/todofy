# Leave a polled status read out of the trace store

Branch: claude/trace-polls-1797962614
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

- Home's page 请求追踪 was read live at 18:05 UTC: the KV store, the platform, a book's conversion and the Newsletter are
  there, no request failed for tracing's sake. Half of its 2,352 requests were Deploy's own question for the node, asked
  every few seconds during a release.
- `tracing.Handler` (packages/go-tracing) takes such paths by name and records them only in the trace of a caller that
  sent one; the platform names `/api/v1/nodeStatus`. The observer's report still shows its own read of the node.
- Tested: the package's own test, the platform's and the KV store's fault tests.
- After the release: during a Deploy the page shows no `GET.api.v1.nodeStatus` of its own.
