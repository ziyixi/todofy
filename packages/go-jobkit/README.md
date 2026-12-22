# go-jobkit

Standard-library batch job helpers and `StorageObjects` client for Go VPS jobs, matching
[py-jobkit](../py-jobkit/README.md).

Both `packages/go-jobkit` and `packages/py-jobkit` verify the same shared JSON test vectors in
[jobkit-cases.json](../py-jobkit/testdata/jobkit-cases.json).

[durable](durable/run.go) runs an app.toml's `[[jobs]]` on top of it: slots, a record of finished steps, timeout,
exclusion and one run record ([Jobs](../../docs/jobs.md)). It is a target of its own, for the services that use it.

`RunContext` is `Run` for a job that must record how it ended: SIGTERM ends the main's context, and the main has a grace
period to return before the process exits with `deadline`. `RequestContext` stops with the same context, and
`RequestOptions.Retryable` names the statuses worth repeating when the default ones do not fit, as `retryable` does in
py-jobkit.
