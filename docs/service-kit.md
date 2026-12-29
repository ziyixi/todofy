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

## A new service

`python3 tools/new_app.py <id> --name 名称 --description "一句话" --domain <domain>` writes a Worker that is complete on the
first day: it answers one page behind the owner's login, Home reads its state, and its release, its address, its place
in the app switcher (under 更多) and its tests with faults are there. Everything it writes passes `//<id>:check` as it is. What the
service does is then these files:

| File | What it says |
| --- | --- |
| `proto/<id>/ui/v1/<id>.proto` | The API: messages and rpcs with their paths. Its `BUILD.bazel` is `api_package()`; [`packages.bzl`](../proto/bazel/packages.bzl) names the package in one line |
| `<id>/worker/src/index.ts` | `api: ownerApi(NotesService, { listNotes, createNote })`: one function for each rpc, from its request message to its answer |
| `<id>/wrangler.toml`, `<id>/migrations/` | The bindings it uses and its tables |
| `<id>/app.toml` | What each store holds and what a loss means, its backup, second copy and restore drill; the services it calls; its plugins |
| `<id>/faults/*.fault.test.ts` | What it does while each of those fails |

```ts
const service = ownerService<Env>({
  app: 'notes',
  domain: 'notes.example.com',
  api: ownerApi(NotesService, {
    listNotes: async (_request, { env }) => {
      const read = env.DB.prepare('SELECT id, text FROM notes ORDER BY id DESC LIMIT 100').all<Row>();
      return create(ListNotesResponseSchema, { notes: (await within('database', 5000, read)).results.map(note) });
    },
  }),
  pages: ({ ASSETS }) => ASSETS,
});
export default { fetch: service.fetch } satisfies ExportedHandler<Env>;
```

[`ownerService`](../packages/worker-kit/src/owner-service.ts) checks the login, Origin and CSRF and the size of a body
before a handler runs, reads and writes the messages, and answers errors in the common form. A handler throws an
`RpcError` with a reason of the app; a call limited with `within` answers "unavailable, try again" by itself. An app
without stored data reports to Home with [`statelessStatus`](../packages/ops-kit/src/stateless.ts). An app whose
data one Durable Object holds says `api: { object: (env) => … }` and answers there with `objectApi` and the same
handlers ([`money/worker/src/state.ts`](../money/worker/src/state.ts)). An older app with downloads, a machine API of its
own or a maintenance mode names them in the same call
([`mail-hero/worker/src/owner.ts`](../mail-hero/worker/src/owner.ts), [worker-kit](../packages/worker-kit/README.md)); one
that answers two proto services gives a list ([`dashboard/worker/src/http.ts`](../dashboard/worker/src/http.ts)).

## A Worker's build files

[`tools/service-kit/worker.bzl`](../tools/service-kit/worker.bzl) has one macro per directory. Links is the example:

| File | Macro |
| --- | --- |
| [`links/BUILD.bazel`](../links/BUILD.bazel) | `worker_app`: bundle, release archive and target, checks, configuration |
| [`links/worker/BUILD.bazel`](../links/worker/BUILD.bazel) | `worker_code`: types, lint, the workspace packages of `package.json` |
| [`links/worker/src/BUILD.bazel`](../links/worker/src/BUILD.bazel) | `worker_sources`: its plugins and protos |
| [`links/worker/test/BUILD.bazel`](../links/worker/test/BUILD.bazel) | `worker_tests`: unit tests and tests in workerd |
| [`links/deploy/BUILD.bazel`](../links/deploy/BUILD.bazel) | `worker_deploy`: the release wrapper, the app's own check after a release (`check.sh`) and its tests |
| [`links/faults/BUILD.bazel`](../links/faults/BUILD.bazel) | `worker_faults`: the tests below |
| [`links/web/BUILD.bazel`](../links/web/BUILD.bazel) | `web_package` ([`web.bzl`](../tools/bazel/web.bzl)): the page's bundle with its checks, type check and lint, from its `package.json` |
| [`dashboard/web/src/BUILD.bazel`](../dashboard/web/src/BUILD.bazel) | `web_sources` ([`web.bzl`](../tools/service-kit/web.bzl)): the web UI's sources as one library, its tests as one target, which no release reads |

A macro finds files by where they are, so a new source file needs no edit. What a large app adds is one argument each:
`worker_sources(web_types = …)` for the types its pages import from the Worker, `worker_app(tools = …)` for the programs
its release job runs, and `worker_deploy` and `worker_faults(worker_name = …)` for a Worker whose name is not its
directory's. Home uses them all ([`dashboard/BUILD.bazel`](../dashboard/BUILD.bazel)).

An app whose work takes two Workers released together (Todofy: a gateway and a core without a public address) keeps the
second in a directory of its own with the same files below it. Its `BUILD.bazel` calls `worker_part`
([`todofy/gateway`](../todofy/gateway/BUILD.bazel)), and `worker_app(parts = ["//todofy/gateway"])` puts it into the app's
one release archive and checks. `app.toml` stays one: it names both configurations, every dependency and plugin.

## A Go program

`python3 tools/new_app.py <id> … --target vps` writes a service on the VPS that is complete in the same way: a program
of one file with a health page, its image, its manifests and its release through Flux, its jobs in CI and Deploy, its
line in Home's catalog and a test with faults. It refuses every call until `Authorize` in its `main.go` says who may
call it. Before a change to any VPS service merges, CI starts them all in a new cluster
([the clean VPS drill](ci-cd.md#the-clean-vps-drill)); a new service is in from its first commit.

[`tools/service-kit/go.bzl`](../tools/service-kit/go.bzl) and [`packages/go-service`](../packages/go-service/README.md);
the [platform runtime](../platform/README.md) is the example. How it runs is [below](#releasing-to-the-vps).

- `go_service_library` generates a proto package's Go server interface, routes and client
  ([`platform/go/runtimeapi`](../platform/go/runtimeapi/BUILD.bazel)). The program implements the interface; decoding,
  encoding, error answers and method checks are the kit's.
- `go_service_declaration` turns app.toml's dependencies into Go values, so a program asks for `declared.Storage` and not
  for an address, a timeout and a retry loop.
- `goservice.Mux` answers `/healthz` with the release that is running, which Deploy waits for, and the program's own
  facts; `goservice.Serve` listens and, when told to stop,
  finishes the requests under way.

Python services keep their own code. They declare how they run and what they call the same way, and the same tests run
them, since a test only starts a program and speaks to it. A Worker's requests to a `mockHost` come to the mock by
themselves; a program is told where it is in `SERVICE_HOSTS`, and a small start-up file of the tests puts it in place.
[The Codex gateway's](../codex-gateway/faults/gateway.py) also puts a stand-in in the place of Codex, a program the
gateway runs, so that a test can let it hang, die or refuse; [the Newsletter's](../newsletter/faults/engine.py) starts
the engine, its administration commands and the daily job, which reaches the engine by its name in the cluster.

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

An application of ours reached without a proto service, as Todofy's older machine routes are, says why in `no_proto`
in the place of `service`; a new call to an app of another [domain](service-catalog.md#domains) must name one. `host`
picks one of an application's several addresses.

A Worker's code gives the same limits to `outbound` ([worker-kit](../packages/worker-kit/README.md)); a Go program gets
them with `declared.<Name>.Open(key)`, and a backup its Storage client with `OpenObjects(key)`; a Python program states its own, and a test of its own holds them to the section
([the Newsletter's](../newsletter/tests/test_dependencies_declared.py)). The first two follow the same rules: only a
GET, a HEAD and what the caller says may run twice is asked again, after 429, 5xx or no answer (a request a Go program
hands to `Do` itself is, unless it sets `Once`); the wait doubles from 100 ms or is what `Retry-After` asks for; nothing
outlives the deadline or the caller's own request. A binding that takes no signal (D1, R2, another Worker's entrypoint)
is called through `within`; `limited` puts the same limit on every call of a binding, `limitedD1` on every statement and
batch of a database. A Durable Object's alarm needs that most: while it waits for a binding that never answers, no other
alarm of the object runs, so a queue it works through stands still without an error. A write that was given up on may be
stored all the same: test the retry with `blackhole({ after: callReal() })`.

`tools/service-catalog/catalog.py --check` compares the section with `wrangler.toml`: a Worker that declares one
dependency declares every service binding, except those the catalog writes for other apps' plugins (`ASSISTANT_*`,
`PROGRAMS_*`).

## What fails the build

`//<app>:release` and the Go program itself do not build when app.toml leaves out a backup, a second copy, a restore
drill, monitoring or a registration its platform profile needs ([platform
capabilities](service-catalog.md#platform-capabilities)), a D1 database, R2 bucket or Durable Object class that its
`wrangler.toml` binds, a call to another Worker, a feature only Cloudflare has, or something a plugin needs. An
exemption is written with its reason. The message names the missing section.

## Tests with faults

A `*.fault.test.ts` file starts the production bundle in Cloudflare's own runtime, or the production program, with its
real database, files and Durable Objects. Only what it calls is replaced. The file is all there is to write; its
directory's `worker_faults(…)`, or `vps_service` with `service_test` from
[`defs.bzl`](../tools/service-kit/defs.bzl), makes it a test, type checks it and lints it.

```ts
import { blackhole, expect, expectCall, serviceTest } from '@ziyixi/service-test';

serviceTest('answers a short link in time while D1 hangs', async ({ binding, start }) => {
  const service = await start({ timeScale: 0.1 });
  await makeLink(service, 'docs');
  expectCall(binding('DB'), { sql: /FROM links WHERE key/ }).willOnce(blackhole());
  expect((await service.fetch('/docs', { signal: AbortSignal.timeout(5000) })).status).toBe(503);
});
```

It reads like Google Test and gMock. `expectCall(method, matcher)` takes `.times(n)`, `.willOnce(action)` and
`.willRepeatedly(action)`; the newest expectation that matches answers, and a call nobody expected, or an expectation
that was not met, fails the test. `eventually(assertion)` repeats an assertion until it holds, for what a service does a
moment after it answered.

| What is mocked | How |
| --- | --- |
| A proto service in `[[dependencies]]` | `mock('storage', StorageObjectsService).getObject` |
| A route of a dependency that is not in its proto | `mockRoute('storage', 'PUT', '/v1/objects/*')` |
| A Worker's binding: D1, R2, another Worker's entrypoint | `binding('DB')`, `binding('SHELL')` |
| A host on the internet a service asks by address | `mockHost('https://team.example.com', 'GET', '/keys')` |

| Action | What the dependency does |
| --- | --- |
| `reply(answer)` | Answers; a proto method takes the message or a function of the request |
| `replyError(code, reason)`, `replyHttp(status)`, `fail(message)` | Refuses. A method of an entrypoint rejects with the reason or the message; `replyHttp` and `garbage` are for calls over HTTP |
| `fail(message, { after })` | Does what that reply does, and says it failed: the connection was lost behind a write |
| `blackhole()` | Takes the call and never answers |
| `blackhole({ after })` | Does what that reply does, and its answer never comes: a write that was stored unheard |
| `delay(ms, action)` | Answers late |
| `trickle(action)` | Answers at once, a byte at a time and without an end |
| `garbage()`, `cutAfter(bytes, action)`, `resetConnection()` | Answers nonsense, half an answer, or drops the line |
| `crash({ after })` | The service itself is killed while it waits |
| `takeDown('storage')` in the test's context | Nothing listens there |

A test speaks to a service with `fetch('/path')` or, typed, `client(NotesService)`, and is the owner through the local
login bypass. To test the login itself, `start({ host: 'https://notes.example.com', … })` sends every request to the
Worker's public address, where the bypass does not hold. `service.restart()` starts the program again on the same data,
`advanceClock(ms)` moves a Worker's clock with its alarms, those from before a restart too, and `maxFileBytes` fills a
program's disk by limiting each file in 512-byte blocks. On macOS the harness uses the system zsh in POSIX mode
for the same units as on Linux. `timeScale` shortens the service's own limits, so that a test of a silent dependency need not wait 25 s;
it changes no answer. The first second of every limit stays, because a busy machine misses 0.3 s for a dependency that
does answer: at 0.02 a limit of 25 s ends after 1.5 s. The test itself waits 5 s for an answer. A Worker's limit moreover
ends early only for a dependency that the test holds back, with `blackhole` or `delay`: while any other call is under way
it goes on, at most to its full length, however slow the machine is.

Test a call to the internet with `trickle` as well as with `blackhole`. A limit that ends with the headers, or that
counts anew from one byte to the next (the timeouts of `httpx` and `urllib`), catches the silent host and waits for the
trickling one for ever. In a Worker, `AbortSignal.timeout` handed to `fetch` covers the body too, and so do `limited` and
`outbound` of `@ziyixi/worker-kit`; `within` around a `fetch` does not.

### Any time of the day

A test must pass at any time of the day, and in the weeks to come (rule TEST-CLOCK). Let it fix its clock, or reckon its
dates from now: a row dated by hand is one day older than the service keeps it, and `untilUtc('12:00')` goes to a time of
the day. `bazel test --test_env=SERVICE_TEST_TIME=23:58 //…/faults:fault_test` runs a Worker's tests as if it were that
time (UTC) for the test and the service alike, and `23:58+45d` as if it were 45 days later. Try the minutes around
midnight and around every time of the day the service itself knows, such as the one of a daily report.

A unit or page test, on Linux: `python3 tools/bazel/ci/clocks.py 23:58+45d //…:unit_test`. It moves the clock of every
process the test starts, Python, Node, workerd or a browser, and leaves timers and the times of files as they are. A test
that is about the age of a file has the tag `real-clock` and is left out.

Every week the [New account drill](ci-cd.md#the-new-account-drill) runs all the Workers' tests, and the
[rebuild drill](../tools/rebuild-drill/README.md), at six times of the day, three of them 45 days ahead, and all unit and
page tests at two. What fails there fails on somebody's change within weeks. A program on the VPS reads the machine's own
clock, so its tests are left out, as are the Go tests.

### Reaching the service

`service.client(Api)` calls the public address. `service.client(Api, { binding: { entrypoint: 'Inference', props } })`
comes in over another Worker's service binding, with the `props` that binding carries, and `service.call({ entrypoint:
'Ops' }, 'status')` calls one method of an entrypoint. `service.receiveMail({ from, to, raw })` hands it a mail as Email
Routing does. `service.call({ binding: 'TodofyCore', object: 'inbox-v1' }, 'wake')` calls one of a Durable Object; one
that only another Worker binds goes by its class name. Every object also takes `'serviceTestDatabaseSize'` with a number of
bytes, the size the platform names for its database from then on, since no test can fill one to its limit. `worker_faults(beside = ["//todofy/faults:service"])` runs the
app's other Worker too, bound as in production; `binding('DB')` then reaches either one's bindings. `streamed(text)` as an argument arrives as a stream.

`dependencies` in the test's context lists what app.toml declares, so that one test can hold every dependency to a rule:
Home's tests let each of its apps be silent, slow or wrong in turn, and count the calls of one round
([`home.fault.test.ts`](../dashboard/faults/home.fault.test.ts)).

What it does not reach: calls through `import { env } from 'cloudflare:workers'`, calls to a Durable Object's own
storage, and the time a database function reads for itself.

An application of the private repository uses `worker_service`, `vps_service` and `service_test` from
`@personal_cloud//tools/service-kit:defs.bzl` in the same way. Its `app.toml` needs an `id`, and the directory of the
tests an `eslint.config.js`, since it is linted with its own repository's rules.

The tests are TypeScript for Workers, Go and Python programs alike, so the generated client and mocks, the fault actions
and the plugins' fakes exist once. A language's own unit tests stay in that language.

## Without Cloudflare

Cloudflare runs its Workers in workerd, which is open source and serves the same bundle on any Linux machine, with D1,
R2, KV, Durable Objects and their alarms, queues, cron triggers, assets and the Cache API on its own disk. So a service
that uses only those can move to the VPS as it is. `worker_faults(vps = True)` proves it: the same test files run a second
time with `workerd serve` in Cloudflare's place.

What only Cloudflare has goes through the framework:

| Feature | A service uses | On the VPS |
| --- | --- | --- |
| A binding to another Worker | `[[dependencies]]` and the generated client | The same proto over HTTP |
| Workers AI | Model Router's API (the `ai` plugin) | The same |
| A hosted browser, Analytics Engine | The binding, named in [`[platform.cloudflare_only]`](service-catalog.md#features-only-cloudflare-has) | What that line says |

An app's own build refuses a `wrangler.toml` table that is neither run by workerd nor named that way, and a binding to
another Worker without its `[[dependencies]]`. D1, R2, KV and a Durable Object's storage have no interface of ours.

What the second run does not show: the test answers for the other Workers and calls the cron handler itself, and D1, R2
and KV in workerd are marked experimental by their authors. workerd lets a Worker it reads from a `wrangler.json` call
public addresses only, so a service on the VPS would reach a neighbour by its public name.

## Releasing a Worker

No Worker has release steps of its own. Deploy runs one program for all of them
([release.py](../tools/cloud-release/README.md#what-a-release-runs)): secrets first, every bundle and hostname checked
before anything changes, D1 migrations, deploy, read production back, Access and the app's own check, and the version
before put back when one of these fails. It reads the app's `wrangler.toml`, the inputs its deploy wrapper names and,
for what no other file says, a `[workers.release]` table in `app.toml` (paths Access must guard, hostnames that may
move). An app with a public page Access does not guard checks it in `deploy/check.sh` or `deploy/check.mjs`.

## Releasing to the VPS

A program on the VPS says in `app.toml` how it runs
([the Codex gateway's](../codex-gateway/app.toml), [the converter's](../books-convert/app.toml)):

```toml
[deployment]
args = ["serve"]
before = ["restore"]                         # a command that runs first, on the same data
ports = { http = 8080 }                      # the first one is 8080 and answers /healthz
stop_seconds = 60                            # how long it may take to finish what it is doing
cpu = ["100m", "1"]                          # asked for, and the limit
memory = ["256Mi", "1Gi"]
tmp = "64Mi"
data = { NOTES_DATA_DIR = "/data/notes" }    # where the volume of [[platform.data]] is mounted
env = { NOTES_MODE = "daily" }
after = ["fleet"]                            # releases that go out first
secrets = { NOTES_KEY = "notes-settings" }   # the Kubernetes Secret with it; "notes-settings?" where it may be missing
```

A service of more than one program says more ([the Newsletter's](../newsletter/app.toml) uses most of it):

```toml
[deployment]
command = ["notes"]                          # another program than the image's own entry point
stop = ["notes", "drain", "--timeout", "600"]  # runs in the container before the stop signal, inside stop_seconds
start_seconds = 300                          # how long /healthz may take to answer for the first time
secrets_from = ["notes-settings"]            # every value of a Kubernetes Secret
data = { NOTES_DATA_DIR = "notes-data:/data", NOTES_RULES_DIR = "notes-rules:/rules:ro" }  # one of several volumes
config_maps = { NOTES_SETTINGS_DIR = "settings-notes:/etc/notes-settings?" }  # read-only; "?" where it may be missing

[deployment.programs.rules-sync]             # runs all the time beside the service, from the same image
command = ["python", "-m", "notes.rules_sync"]
cpu = ["20m", "250m"]
memory = ["64Mi", "256Mi"]
data = { NOTES_RULES_DIR = "notes-rules:/rules" }
```

A secret the service must not hold, only something made from it, stays with a command that runs first
([the Codex gateway's](../codex-gateway/app.toml)):

```toml
[deployment.prepare]
command = ["python", "-m", "notes.derive"]
secrets = { NOTES_ROOT_KEY = "notes-root?" }
files = { NOTES_TOKEN_FILE = "notes-token" } # what it writes; the service gets the same variable and may only read
```

With `args` in place of `command` it is one of the image's own program. The files are in memory and go with the Pod. The
command must end well without the secret, or the service never starts.

A program takes `command`, `args`, `before`, `cpu`, `memory`, `data`, `config_maps`, `env`, `secrets` and `secrets_from`,
and has nothing of the service's that it does not name. One called as a job (`daily` for the job `notes-daily`) is what
that job runs, once at each look; without one a job is the service's own `job` command with its data and settings.

`python3 tools/service-catalog/catalog.py` writes `platform/k3s/<app>/` and `platform/flux/releases/<app>.yaml` from it:
the Deployment, its Service, a CronJob for each `[[jobs]]`, the address of each service in `[[dependencies]]`, the probes,
and what Flux needs to take the release. It also writes the jobs that publish the image and release it
([vps_jobs.py](../tools/service-catalog/vps_jobs.py)). No other file lists the VPS services: the release tools read which
there are from each `app.toml` or from `platform/k3s/`. A stale file fails `//.github/scripts:generated_config_test`. What every service
must have is not a field and cannot be left out: no root, no extra capabilities, no service account token, no variables of the
namespace's Services (Kubernetes would set `<SERVICE>_PORT=tcp://…` in every Pod), limits, and a
read-only root file system unless `writable_root = true` says otherwise.

Its image takes one call in its `BUILD.bazel` ([image.bzl](../tools/service-kit/image.bzl)):

```starlark
go_service_image(
    name = "notes",
    binary = "//notes/go/cmd/notes",
)
```

That makes the image of the static program, the commit and the Access policy baked into it, the release target CI and
Deploy look for, and `container_test`, which runs the program's `identity` and `probe` commands in the finished image
without a network.

`python_service_image` ([python_image.bzl](../tools/service-kit/python_image.bzl)) does the same for a Python program: from
its library, its entry point and what is special about it, such as a directory it writes to or a program inside a
package. The same base, user, order of layers and `build-info.json` come with it. `container_test` runs the same two commands
(`books-convert`), or what the service gives it as `probe_sources`. An image made in another way is handed to `service_image`.

`image` in `app.toml` is the package of the registry the image goes to: the service's own, or `ghcr.io/ziyixi/todofy-platform`,
where its tags begin with its name. **A new service takes the platform's.** The registry makes every new package private,
k3s pulls without a login, and only the owner can open a package, by hand in a browser; the platform's is open.

**A new service needs one step by hand after its merge:** apply `platform/flux/releases` with Private administration
([Flux](../platform/flux/README.md#installing-and-changing-it)). Until then Flux does not know the service, and its Deploy job
waits until its time is up.

Deploy keeps an eligible public service on its verified running commit when the image differs only by its
build revision and the release files match. An explicit CI dispatch still requests a release. The
[desired state](../tools/deploy-state/README.md#desired-state) records both commits.

A release never deletes by omission: an object that is no longer generated must be named with its reason in
`platform/k3s/<app>/removed.toml` ([flux-release](../tools/flux-release/README.md)).

## Long work

Work that outlives its request (a job, a model batch, a computation on another machine) has one shape,
[`common.operations.v1`](../proto/common/operations/v1/operations.proto): a service's own typed method starts it and
answers an `Operation`, and the result comes from the service's own typed method. No service offers `GetOperation` and
`CancelOperation` of that package yet: today operations are the runs of [jobs](jobs.md), which travel in their service's status.
