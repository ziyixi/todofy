# @ziyixi/tracing

Request tracing for the Workers, on OpenTelemetry. The Workers runtime makes the spans; this package adds the two facts
it cannot know, and nothing else. It is the plugin `tracing` of a Worker
([service plugins](../../docs/service-plugins.md)): with `plugins = ["//packages/tracing"]` and `[plugins.tracing]` the
release checks `[observability.traces]`. Until the export destination is available, the check also accepts
`enabled = false`. When enabling export, update every Worker that uses the plugin, including those maintained
separately, and the Worker template. Set `enabled = true`, `destinations = ["traces"]` and `persist = false`.
Remove the disabled case from `span_export_problem` in the same change so the check catches omissions.

| The runtime does by itself                                                     | This package adds                                                                                            |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| A span for every handler, binding call, Durable Object call and outgoing fetch | `step(name, work, run)`: a span for one step of a piece of work, with the IDs of that work                   |
| One trace through service bindings and Durable Object calls                    | `inject(headers)`: the caller's `traceparent` on a call the platform does not follow (another host, the VPS) |
| The export, after the run, outside the request                                 | `extract(headers)`: a link from the current span to that caller                                              |

## Why steps carry IDs

An alarm, a job, a retry or a finished batch starts a new trace, minutes or days after the request that caused it.
Every app already stores an ID for such work (a mail, an event, a batch). A step names those IDs, and the store puts
all traces that share one back together. No app needs a new column, and work that was already queued is covered.

- `name` is a constant of the code: `mail.parse`, not a value.
- `work` holds opaque IDs only. Addresses, titles, URLs and amounts do not match the pattern and are left out.
- A step that creates the next ID (a mail's event) runs inside a `step` with both, which joins the two halves.

## Use

```ts
// The Worker's entry module, once. Every other module imports '@ziyixi/tracing', so Node tests stay possible.
import '@ziyixi/tracing/worker';

await step('mail.parse', [message.id], () => parse(message)); // around the work
inject(headers); // right before a fetch to another host; or, around every attempt of such a dependency:
outbound('gateway', upstream, limits, { send: carry }); // @ziyixi/worker-kit
extract(request.headers); // after the request is authenticated
```

Workers cannot adopt a caller's trace, so `extract` makes a link; the OpenTelemetry SDKs on the VPS adopt it.

## Promises

- Without an installed tracer every function does nothing; a tracer that throws is ignored.
- `step` runs its work exactly once and passes its result or error on. That it failed is noted, the message is not.
- Nothing waits, retries, stores or sends. A store that is down costs an app nothing.

`bazel test //packages/tracing:check`
