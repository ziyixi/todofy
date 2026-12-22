# Service kit

One way to write a service, whether it runs as a Cloudflare Worker or as a program on the VPS. A service is a proto, an
`app.toml` and its business code; the kit supplies the build files, the calls to other services with their limits, the
features several services share ([plugins](service-plugins.md)) and tests that run the real program while what it
depends on fails.

| Where | What it says |
| --- | --- |
| `proto/` | The interfaces between services. Client, server and mocks are generated from them |
| `<app>/app.toml` | Whom it calls, how long it waits and how often it asks, which plugins it uses, its platform capabilities |
| Code | The business logic. What stays inside one service is not in a proto |

The two platforms stay independent: neither needs the other to run, and a service on one calls a service on the other
over HTTP like any other client.

## A Worker's build files

[`tools/service-kit/worker.bzl`](../tools/service-kit/worker.bzl) has one macro per directory. Links is the example:

| File | Macro |
| --- | --- |
| [`links/BUILD.bazel`](../links/BUILD.bazel) | `worker_app`: bundle, release archive and target, checks, configuration |
| [`links/worker/BUILD.bazel`](../links/worker/BUILD.bazel) | `worker_code`: types, lint, the workspace packages of `package.json` |
| [`links/worker/src/BUILD.bazel`](../links/worker/src/BUILD.bazel) | `worker_sources`: its plugins and protos |
| [`links/worker/test/BUILD.bazel`](../links/worker/test/BUILD.bazel) | `worker_tests`: unit tests and tests in workerd |
| [`links/deploy/BUILD.bazel`](../links/deploy/BUILD.bazel) | `worker_deploy`: the release wrapper and its tests |
| [`links/faults/BUILD.bazel`](../links/faults/BUILD.bazel) | `worker_faults`: the tests below |

A macro finds files by where they are, so a new source file needs no edit. The release bundle is the same file, byte for
byte, as the hand-written build files gave.

## A Go program

[`tools/service-kit/go.bzl`](../tools/service-kit/go.bzl) and [`packages/go-service`](../packages/go-service/README.md);
the KV store is the example.

- `go_service_library` generates a proto package's Go server interface, routes and client
  ([`kv-store/go/kvstoreapi`](../kv-store/go/kvstoreapi/BUILD.bazel)). The program implements the interface; decoding, encoding, error
  answers and method checks are the kit's.
- `go_service_declaration` turns app.toml's dependencies into Go values, so a program asks for `declared.Storage` and not
  for an address, a timeout and a retry loop.
- `goservice.Mux` answers `/healthz` with the program's own facts, and `goservice.Serve` listens and, when told to stop,
  finishes the requests under way.

Python services keep their own code. They declare their dependencies the same way, and the same tests run them, since a
test only starts a program and speaks to it.

## Calling another service

```toml
[[dependencies]]
id = "storage"
app = "storage"                              # "external" for a service that is not ours
service = "storage.objects.v1.StorageObjectsService"  # its proto service; needed when via is "http"
via = "binding"                              # or "http"
name = "BACKUP_COPIES"                       # the binding, or the variable that holds the address
attempt_ms = 120000                          # one attempt, its answer's body included
deadline_ms = 120000                         # all attempts and the waits between them
attempts = 1
```

The code gives the same limits to `outbound` ([worker-kit](../packages/worker-kit/README.md)) or gets them with
`declared.<Name>.Open(key)` in Go. Both follow the same rules: only a GET, a HEAD and what the caller says may run twice
is asked again, after 429, 5xx or no answer; the wait doubles from 100 ms or is what `Retry-After` asks for; nothing
outlives the deadline or the caller's own request. A binding that takes no signal (D1, R2, another Worker's entrypoint)
is called through `within`; `limited` puts the same limit on every call of a binding, which whatever an alarm waits
for needs.

`tools/service-catalog/catalog.py --check` compares the section with `wrangler.toml`: a Worker that declares one
dependency declares every service binding.

## What fails the build

`//<app>:release` and the Go program itself do not build when app.toml leaves out a backup, a second copy, a restore
drill, monitoring or a registration its platform profile needs ([platform
capabilities](service-catalog.md#platform-capabilities)), or something a plugin needs. An exemption is written with its
reason. The message names the missing section.

## Tests with faults

A `*.fault.test.ts` file starts the production bundle in Cloudflare's own runtime, or the production program, with its
real database, files and Durable Objects. Only what it calls is replaced. The file is all there is to write; its
directory's `worker_faults(…)`, or `vps_service` with `service_test` from
[`defs.bzl`](../tools/service-kit/defs.bzl), makes it a test, type checks it and lints it.

```ts
import { blackhole, expect, expectCall, serviceTest } from '@ziyixi/service-test';

serviceTest('answers a short link in time while D1 hangs', async ({ binding, start }) => {
  const service = await start({ timeScale: 0.02 });
  await makeLink(service, 'docs');
  expectCall(binding('DB'), { sql: /FROM links WHERE key/ }).willOnce(blackhole());
  expect((await service.fetch('/docs', { signal: AbortSignal.timeout(2000) })).status).toBe(503);
});
```

It reads like Google Test and gMock. `expectCall(method, matcher)` takes `.times(n)`, `.willOnce(action)` and
`.willRepeatedly(action)`; the newest expectation that matches answers, and a call nobody expected, or an expectation
that was not met, fails the test.

| What is mocked | How |
| --- | --- |
| A proto service in `[[dependencies]]` | `mock('storage', StorageObjectsService).getObject` |
| A route of a dependency that is not in its proto | `mockRoute('storage', 'PUT', '/v1/objects/:id')` |
| A Worker's binding: D1, R2, another Worker's entrypoint | `binding('DB')`, `binding('SHELL')` |
| A host on the internet a Worker asks by address | `mockHost('https://team.example.com', 'GET', '/keys')` |

| Action | What the dependency does |
| --- | --- |
| `reply(answer)` | Answers; a proto method takes the message or a function of the request |
| `replyError(code)`, `replyHttp(status)`, `fail(message)` | Refuses |
| `blackhole()` | Takes the call and never answers |
| `delay(ms, action)` | Answers late |
| `garbage()`, `cutAfter(bytes)`, `resetConnection()` | Answers nonsense, half an answer, or drops the line |
| `crash({ after })` | The service itself is killed while it waits |
| `takeDown('storage')` in the test's context | Nothing listens there |

`service.restart()` starts the program again on the same data, `advanceClock(ms)` moves a Worker's clock with its alarms,
and `maxFileBytes` fills a program's disk. `timeScale` shortens the service's own limits, so a test of a 5 s limit takes
0.1 s; it changes no answer.

`service.client(Api)` calls the public address. `service.client(Api, { binding: { entrypoint: 'Inference', props } })`
comes in over another Worker's service binding, with the `props` that binding carries, and
`service.call({ entrypoint: 'Ops' }, 'status')` calls one method of an entrypoint.
`service.call({ binding: 'TodofyCore', object: 'inbox-v1' }, 'wake')` calls one of a Durable Object; one that only
another Worker binds goes by its class name. `streamed(text)` as an argument arrives as a stream.

What it does not reach: calls through `import { env } from 'cloudflare:workers'`, calls to a Durable Object's own
storage, and the time a database function reads for itself.

The tests are TypeScript for Workers, Go and Python programs alike, so the generated client and mocks, the fault actions
and the plugins' fakes exist once. A language's own unit tests stay in that language.

## Long work

Work that outlives its request (a job, a model batch, a computation on another machine) has one shape,
[`common.operations.v1`](../proto/common/operations/v1/operations.proto): a service's own typed method starts it and
answers an `Operation`; `GetOperation` and `CancelOperation` are the same everywhere; the result comes from the service's
own typed method.
