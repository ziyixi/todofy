# traces: agent notes

The root [`AGENTS.md`](../AGENTS.md) applies here too. Design: [`README.md`](README.md) and
[`docs/storage.md`](docs/storage.md). Rules of this app:

- **An allow-list, never a filter.** `worker/src/otlp.ts` names what is kept: IDs, names of code, times, states and the
  provider an outgoing call went to. The runtime's spans also carry full URLs, SQL, mail addresses, object keys and
  places; none of it may be stored, logged or answered. A new field needs a reason and a test that shows nothing else
  comes with it. Outside hosts are kept only by the names in `TARGETS`: a watched site says what the owner reads.
- **Nobody waits for this app.** It is never in a caller's path: no service calls it, no release of another app depends
  on it being up, and an exporter drops what it cannot deliver.
- **Its own traces stay off** (`wrangler.toml`): each export it receives would be exported in turn.
- **`POST /v1/traces` is the only public route**, and it answers nothing but a status. Reading is `TracesApi` over Home's
  service binding.
- **Closed days are immutable.** A day is archived once, under one key a part, create-only. The daily backup holds the
  index only and names the day files (`evidence/`); never put the live tables into it.
- **Deleting** happens in one place, `clean` in `worker/src/archive.ts`: files older than any backup that names them. No
  R2 lifecycle rule.
- **The API is `traces.query.v2`**: change `proto/traces/` first and run its lint, API lint and breaking checks.
- **Log lines** carry error names, days and counts, never an ID or a service's name.
- **Deployed by Deploy only**, through `deploy/deploy-vars.mjs`; no `--remote` commands and no paid product.
- Run `bazel test //traces:check`. A change of a table raises `SCHEMA_VERSION` and changes
  [`docs/storage.md`](docs/storage.md).
