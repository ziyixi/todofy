# go-service

The Go half of the [service kit](../../docs/service-kit.md): what every service on the VPS does the same way. The
[platform runtime](../../platform/README.md) uses it, and so does each service `tools/new_app.py` writes for the VPS.

- `Mux` and `Unary` answer a proto method over HTTP: no query, body limit, wire JSON, error answers. `Get` answers a
  method whose proto binds it to GET, from its path and query. `Raw` is for a route that carries bytes; `Health`
  answers `/healthz` with the release that is running, which the platform's status API reads. `go_service_library`
  (`tools/service-kit/go.bzl`) generates the calls from a proto package. `Options.BadRequest` is the reason of a
  refused request where an API had its own before.
- `Serve` listens on the program's ports and finishes the requests under way when it is told to stop.
- `Main` runs the command that the first argument names (`serve`, `restore`, `job`, `probe`). `identity`, which prints
  the commit the image was built from, comes with it. `Probe` is a `probe` that asks the health page.
- `Dependency` calls a service from app.toml's `[[dependencies]]` within its limits. A `Wrap` goes around every attempt.
  `Request.Answers` names a status that is an answer on this route and a failure elsewhere. `OpenAt` takes an origin the
  service read itself, and `OpenObjects` gives a backup its Storage client ([go-jobkit](../go-jobkit/README.md)).
- `SERVICE_TIME_SCALE`, which only tests set, shortens those limits beyond their first second.

`bazel test //packages/go-service:check` runs its tests; `//platform/faults:check` runs the same code in the real program.
