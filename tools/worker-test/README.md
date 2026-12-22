# Worker test harness pieces

The Workers' workerd test harnesses (`<app>/worker/test/runtime/harness.ts`) import
[`worker-test.mts`](worker-test.mts) as test tooling: the Worker's esbuild bundle, Miniflare's log capture, an owner's
mutation headers, an answer read as soon as it arrives (`readAtOnce`: a harness's `fetch` goes through it, or a test
that waits for a second answer can lose the first one's body), D1 migrations as wrangler applies them, a probe Worker's
calls, request IDs, Status reasons, rejections and D1's row meter. Each harness keeps what is its own: its Workers, bindings, fakes and the methods its
tests call.

It imports Node builtins only; a harness passes its own esbuild `build`. Runtime tests (`workerd_vitest_test`) and
smoke tests carry it in their runfiles, and the Workers' runtime type checks read its declarations. Its unit checks run
with:

```sh
bazel test //tools/worker-test:check
```

[`owner-surface.mts`](owner-surface.mts) holds what every owner surface's ops-v1 status test checks the same way:
synthetic deployed Access settings, each setting that leaves the surface unready, and the host names its page address
must refuse. The unit tests (`<app>/worker/test/ops-status.test.ts`, and the app template's) import it and carry
`//tools/worker-test:lib` in their data; `worker_package`'s unit type check reads its declarations.

[`jwt.mts`](jwt.mts) is the synthetic Cloudflare Access issuer the Workers' tests sign an owner's requests with: an RS256
key made with Web Crypto, its JWKS and `accessClaims` for a login of an hour. The unit and workerd suites that verify
Access as in production (`<app>/worker/test/**`, `todofy/gateway/test/runtime/cpu.test.ts`) import it and carry
`//tools/worker-test:lib` in their data (a runtime helper library's `deps`); their type checks read its declarations.

[`wrangler-files.mts`](wrangler-files.mts) stands in for `wrangler r2 object` when a runtime test rehearses an app's
restore tool, `<app>/tools/backup-restore.ts` (Personal MCP, Tasks, Watch): the real wrangler takes about a second an
object, so it carries only the manifests, and the parts go through files. `test/wrangler-files.test.mts` checks it.
