# py-tracing

Request tracing for the Python services on the VPS (`ziyixi_tracing`), on the OpenTelemetry SDK: what
[`@ziyixi/tracing`](../tracing/README.md) is for the Workers. It behaves as [go-tracing](../go-tracing/README.md) does,
which documents the deployment's settings, what is sent and what a store that is down costs.

```python
stop = start("codex-gateway")  # once
app = Traced(app, stop)  # an ASGI application's requests, named by the route that answered; it calls
# stop(), which sends the last spans, once the application has shut down
with call("storage") as attempt:  # one attempt of a call to another service
    response = client.get(url, headers=attempt.headers)
    attempt.answered(response.status_code)
    # call("storage", alone=False): only as part of a step, for one that polls
with step("backup.upload", [backup_id]):  # a step of a piece of work
    upload()
    pool.map(inside(upload), parts)  # a pool's threads begin without a step; inside() takes the caller's along
```

It is the plugin `tracing` of a Python program: `plugins = ["//packages/py-tracing"]` in `python_service_image`,
`[plugins.tracing]` and the dependency `traces` in app.toml. The exporters' token comes from the Fleet report key. A
service that holds that key (`FLEET_REPORT_HMAC_KEY`) needs nothing more. For one that must not hold it, a container that
runs first has the key and leaves the token in a file:

```toml
[deployment.prepare]
command = ["python", "-m", "ziyixi_tracing.exporter_token"]
secrets = { FLEET_REPORT_HMAC_KEY = "fleet-observer-settings?" }
files = { TRACES_TOKEN_FILE = "traces-token" }
```

`bazel test //packages/py-tracing:check`: ruff, and the package against a store in memory, the export shared with
go-tracing included.
