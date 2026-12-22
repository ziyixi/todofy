# Request tracing for the services on the VPS and the last Workers

Branch: claude/project-thread-7spo8q
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: traces, newsletter, codex-gateway, platform, kv-store, service-kit, model-router, storage, todofy, fleet, dashboard, books, books-convert, website-relay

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
- The shelf, its converter and the website's sync have the plugin too: a book from its upload to its converted files is
  one piece of work, by the book's ID. The converter asks for work every 30 seconds; a call that found none leaves no
  span (`call(…, alone=False)`).
- `tools/new_app.py` makes every new application with the plugin, a Worker and a VPS service alike.

## Evidence

- Fault tests of the real programs, those on the VPS 20 runs each: a trace store that is silent or down changes no answer, no
  report, no edition and no backup; no export holds a prompt, an address, a title or a file's name.

## Left

- The private application is not connected (owner, 2026-12-22). The website is files alone: no Worker runs, so there is
  nothing to record.

## After release

In [the store's follow-up](../../../handoff/trace-store-first-release.md).
