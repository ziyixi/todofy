# Worker test harness pieces

The Workers' workerd test harnesses (`<app>/worker/test/runtime/harness.ts`) import
[`worker-test.mts`](worker-test.mts) as test tooling: the Worker's esbuild bundle, Miniflare's log capture, an owner's
mutation headers, D1 migrations as wrangler applies them, a probe Worker's calls, request IDs, Status reasons,
rejections and D1's row meter. Each harness keeps what is its own: its Workers, bindings, fakes and the methods its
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
