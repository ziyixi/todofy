# go-tracing

Request tracing for the Go services on the VPS, on the OpenTelemetry SDK: what
[`@ziyixi/tracing`](../tracing/README.md) is for the Workers, with the same steps, work IDs and promises.
[py-tracing](../py-tracing/README.md) is the Python counterpart.

```go
defer tracing.Start("newsletter", declared.Traces)()           // once, in main: sends the last spans on the way out
handler := tracing.Handler(mux)                             // a listener's requests, named by their route's pattern
storage, err := declared.Storage.Open(key, tracing.Transport) // each attempt of a call to another service
err = tracing.Step(ctx, "backup.upload", []string{id}, run) // a step of a piece of work
durable.Options{Dir: dir, Around: tracing.Try}              // every try of the service's jobs, a step each
declared.Storage.OpenObjects(key, tracing.Within(ctx))      // a client that takes no context, in the step of ctx
```

- It is the plugin `tracing` of a Go program ([service plugins](../../docs/service-plugins.md)):
  `plugins = ["//packages/go-tracing"]`, `[plugins.tracing]` and the dependency `traces` in app.toml, whose variable
  `TRACES_ORIGIN` the deployment sets. The exporters' token is derived from the Fleet report key where the service holds
  that key (`FLEET_REPORT_HMAC_KEY`). One that must not hold it reads the file `TRACES_TOKEN_FILE`, which the command
  `tracing.Prepare` writes in an init container of its own (`platform/k3s/platform/platform-runtime.yaml`). Without an
  origin or a token nothing is recorded, and a caller's trace still goes on to the next service.
- A request that carries `traceparent` joins the caller's trace, as a Worker's
  [`inject`](../tracing/README.md#use) sends it. `/healthz` is not recorded. A path that a program asks again and
  again until the answer changes is named to `tracing.Handler(mux, "/api/v1/nodeStatus")`: it is recorded only in the
  trace of a caller that sent one.
- Spans leave in the background, a batch every five seconds, each sent once. A full queue, a store that refuses and a
  store that never answers all lose spans and nothing else; stopping waits three seconds at most.
- `export.go` names the fields that leave: IDs, the service, the span's name, kind, times, whether it failed, the HTTP
  status, the step and its work IDs. Paths, queries, headers, addresses and error texts stay in the process.

[testdata/export.json](testdata/export.json) is one export. This package and py-tracing must write it byte for byte, and
the store's own test reads it. `bazel test //packages/go-tracing:check`
