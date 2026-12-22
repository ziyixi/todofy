# Request tracing for the services on the VPS

Branch: claude/project-thread-7spo8q
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: traces, newsletter, codex-gateway, platform, kv-store, service-kit, model-router, storage, todofy, fleet, dashboard

## Done

- The Codex gateway, the Newsletter and the platform's program have the plugin `tracing`. The engine of the Newsletter is
  as it was: its steps and its calls are wrapped, nothing else.
- What belongs together is one piece of work: an edition's steps, models, mail and archive by its run and its number; an
  operation by its request number, from Home's click to Newsletter's answer.
- A call between the VPS and a Worker is joined on both sides. A Worker cannot adopt a caller's `traceparent`, so it
  records a link to it, and only after it has checked who calls: Model Router, Storage, Todofy's gateway and Fleet.
  Model Router, Home and the newsletter console send theirs along to the VPS, which adopts it.
- `[deployment.prepare]` in app.toml ([service kit](../../service-kit.md)): a command in an init container of its own
  makes the exporters' token from the Fleet report key and leaves it in memory. The Newsletter, the Codex gateway and the
  status daemon never hold that key. The observer and the platform's backup held it already.
- `packages/go-tracing/tracedjob` is what the KV store's jobs did themselves: one try of a job with its calls to
  Storage.
- A Python service sends its last spans when it is asked to stop, for at most three seconds.

## Evidence

- Fault tests of the four real programs, 20 runs each: a trace store that is silent or down changes no answer, no
  report, no edition and no backup; no export holds a prompt, an address, a title or a file's name.

## Left

- The website and its relay have no tracing. The private application is not connected (owner, 2026-12-22).

## After release

In [the store's follow-up](../../../handoff/trace-store-first-release.md).
