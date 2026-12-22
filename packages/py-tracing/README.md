# py-tracing

Request tracing for the Python services on the VPS (`ziyixi_tracing`), on the OpenTelemetry SDK: what
[`@ziyixi/tracing`](../tracing/README.md) is for the Workers. It behaves as [go-tracing](../go-tracing/README.md) does,
which documents the deployment's settings, what is sent and what a store that is down costs.

```python
stop = start("codex-gateway")               # once; call stop() on the way out: it sends the last spans
app = Traced(app)                           # an ASGI application's requests, named by the route that answered
with call("storage") as attempt:            # one attempt of a call to another service
    response = client.get(url, headers=attempt.headers)
    attempt.answered(response.status_code)
with step("backup.upload", [backup_id]):    # a step of a piece of work
    upload()
```

`bazel test //packages/py-tracing:check`: ruff, and the package against a store in memory, the export shared with
go-tracing included.
