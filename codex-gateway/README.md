# Codex gateway

The private executor runs only `gpt-6.2-sol` (the Newsletter's model) and `gpt-6.1-sol` through `openai-codex==0.179.0` and
the matching bundled CLI.
It uses the existing subscription login at `CODEX_HOME`; there is no provider API key or model fallback.
Provider details stay here. Applications call the Router's generated `modelrouter.inference.v1` API.

## Execution API

The data-plane K3s Tunnel (`platform_services_host`) reaches `/api/codex/v1/model/*` through the cluster's
`codex-gateway` Service. The equivalent `/api/model/v1/*` paths work locally;
both decode the same generated request types.

- `GET .../models` returns the two native models and supported efforts without starting the SDK.
- `POST .../generations:generate` takes flat model, input, instruction blocks, effort and optional JSON Schema.
  It returns one final Generation with a server-generated request name, model, output, usage, actual web
  observations and a safe error when execution fails. Empty effort preserves the SDK model default.
  A nonzero output-token cap is unsupported. `allow_fallback` permits no alternate model here.
- `POST .../conversations` opens Newsletter's context using its caller-chosen `conversations/{UUID}` name,
  model, instructions, effort, schema, web-research switch and total timeout. Success returns `{}`.
- `POST .../conversations/{UUID}:close` returns `{}` only after SDK/process/workspace cleanup completes.
  Repeated close of an absent context succeeds. Cleanup failure returns a safe unavailable error.

A context turn supplies `conversation` and `input`, without replacement model/options. The same ephemeral SDK
thread handles both turns. Contexts live only in the process, expire after at most 840 seconds, and are never
resumed after restart. There is no context database, request deduplication, operation UUID or replay mechanism.
A duplicate active context name is rejected.

Each generation defaults to 110 seconds and can request up to 840 seconds, bounded by the remaining context
lifetime. Concurrent operations on one context are rejected. Close can cancel an active turn or pending setup,
waits at most 10 seconds for a cancelled turn (cleanup then stops the Codex process under it) and then for cleanup.
Standalone generations also use a temporary workspace and ephemeral SDK thread.
A completed context turn with `INTERNAL / MODEL_INVALID_ANSWER` keeps its thread for a caller's format
correction within the original context lifetime. Its failed output stays empty; reported usage and web
observations remain available. Other execution failures close the context. The executor never retries a turn.
The transport accepts at most 3 MiB of request JSON and 2 MiB of final output. JSON Schema validation fetches no
external references. Ordered instruction blocks are joined in order; cache hints do not promise cache control.

Generate and Create accept private `Accept: text/event-stream` transport to keep the Tunnel connection alive.
It sends `ready`, a heartbeat every 15 seconds and one `result`; setup failures after headers use a terminal
`error` containing the shared RPC Status body. Create's result is `{}`. Without that Accept header the response
is final JSON. This transport stays between Router and executor; applications receive only the final result.
Disconnect cancels the operation and waits for cleanup.

`web_research=true` is available only when creating a context. It enables hosted live web and its required
code-mode host. Search/open observations come from completed SDK events; output text cannot manufacture them.
Shell, local file tools, browser, desktop, apps, plugins, skills and MCP servers stay disabled.
SDK token snapshots are cumulative: later turns subtract the prior trusted snapshot. Input/output totals include
cache and thinking consumption; cache counters are subsets. Missing or invalid snapshots leave usage unavailable.

## Authentication and runtime

Every inference/control route requires one `Cf-Access-Jwt-Assertion`. The shared check
([packages/py-access](../packages/py-access/README.md), caller `service`) uses PyJWT to verify RS256 signatures against
the fixed issuer's cached JWKS, exact issuer/audience, expiry and issuance time (60 seconds of clock-skew leeway),
then the documented service-token claims (`type=app`, nonempty `common_name`, empty `sub`). Neither header
presence nor a Bearer token authorizes a localhost request. See [JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
and [service-token claims](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/).

The image bakes public issuer/audience from `config/cloud.toml` and `config/resources.toml` alongside its source
SHA, and the inference token's client digest (`access_client_digests`, the SHA-256 of its client ID from the infra
output `codex_gateway_client_digest`) once it is recorded: then only that token's assertions pass. No auth environment
overrides or extra shared token are used. Privileged Platform authentication is separate.
`/healthz` stays an unauthenticated, content-free local liveness probe with the baked source SHA, release request
ID and `login_state`. It makes no call of its own: `login_state` is `unknown` until a call settles it, `ok` after
a turn ran, and `invalid` after three model-auth failures in a row with no success since.

`CODEX_HOME` is the existing login-only mount. Startup makes a private temporary CLI home and links only
`auth.json` into it; token refresh writes through that link. Caches, skills and SQLite files stay out of the
shared login directory. The SDK account must be the subscription account type. The lock pins matching SDK/CLI
versions, which CI checks.
The final launch environment removes unrelated credentials. A dedicated process group covers hosted-tool
children, and Linux parent-death notification handles abrupt server termination. Container restart discards
its temporary files. After a stop signal the server keeps serving until no context is open and no turn runs, at most
30 minutes; a context whose close failed takes no turn any more and is not waited for. After the 30 minutes it refuses
new calls and lets the turns still running answer; the Pod's grace period covers both. A release therefore interrupts
nobody, and callers retry only through the minute or two in which the next Pod starts, or, after the 30 minutes, until
the last turn has ended too.
No prompts, responses, private URLs, credentials or vendor error text are logged; access logging is disabled.
Each request is one trace in the [trace store](../traces/README.md), with the steps `codex.start` and `codex.turn`: names,
times and statuses only ([`packages/py-tracing`](../packages/py-tracing/README.md)). A silent trace store delays no
answer.

Build the final OCI archive from the repository root:

```sh
bazel build //codex-gateway --platforms=//tools/bazel/images:linux_amd64 --embed_label=<full-commit-sha>
```

`//codex-gateway:check` includes the locked unit/Ruff checks and the real offline container probe on Linux Docker hosts. The image acceptance uses synthetic JWTs and a fake executor with networking disabled.

## Home and usage

Home's Codex gateway row shows only the process, release and login evidence that the five-minute Platform/Fleet
observer reads from `/healthz`, like Newsletter's; an `invalid` login shows as `codex_login_invalid`. The gateway keeps no usage store. Requests, tokens, failures and
durations are the Model Router's request records; its console is the one usage view.

## Offline checks

```sh
bazel test //codex-gateway:check
```

Tests use a fake SDK, real synthetic RSA-signed JWTs, local JWKS and synthetic processes.
They cover two turns, web observations, usage gaps/deltas, JSON/SSE, Empty create/close replies, timeouts,
cancellation and cleanup acknowledgement. They do not log in or call a model.
[Fault tests](faults/codex-gateway.fault.test.ts) start the whole gateway with a stand-in for Codex that hangs, dies or
refuses ([how they work](../docs/service-kit.md#tests-with-faults)).
The image probe runs under `--network none` with synthetic JWTs and a fake executor. Linux CI verifies parent-death
process cleanup; that test is skipped on other platforms.
