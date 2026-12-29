# Runtime status

This package observes configured workloads. It never discovers arbitrary workloads, reads logs or returns Kubernetes
objects, provider responses, private names or credentials.

`RuntimeService` (`proto/platform/runtime/v1`) is served through [go-service](../../../packages/go-service/README.md);
errors use the shared Google RPC Status. Unknown workload aliases and invalid queries fail before anything is read.

- `config.go`: bounded public configuration, sixteen unique workload aliases at most.
- `reader.go`: one observation of every workload within twelve seconds together; each call also has its own limit from
  `platform/app.toml`. The Kubernetes reads are fixed (`platform/go/kube`), with the Pod's rotating credentials and a
  verified CA.
- `business.go`: what an application says about itself. Newsletter answers through its private monitor-only JSON
  interface (`platform/go/newsletter`); the daemon itself uses its image's build record and its startup request ID; every
  other service's bounded `/healthz` answers its baked source SHA and startup request ID. Process health does not
  establish Codex login, subscription quota or successful inference.
- `evidence.go`: combines the running container's digest, the generation and what the process was built from. Desired
  specs and annotations cannot supply the actual identity. A missing generation stays absent.
- `service.go` caches the node snapshot for thirty seconds.
- `delivery.go` reads one named stage and its registry source on demand. The status account needs only named
  get permissions in the controller namespace. It compares observed generations, signature and revision, and
  returns a digest only for a verified application or a matching write hold. No list or credential read is used.

The server listens on container port 8080. Status reads require the private ClusterIP transport or Cloudflare Access on
the runtime host: Deploy and the reconcile read it there without a kubeconfig, SSH key or Kubernetes token.

`PLATFORM_RUNTIME_CONFIG` selects `/etc/personal-cloud/runtime.json` by default:

```json
{
  "version": 1,
  "repository": "example/personal-cloud",
  "node_key": "vps",
  "namespace": "personal-cloud",
  "workloads": [
    {
      "workload_key": "newsletter",
      "deployment": "newsletter",
      "container": "newsletter",
      "release_configmap": "newsletter-release",
      "adapter": "newsletter"
    },
    {
      "workload_key": "platform-runtime",
      "deployment": "platform-runtime",
      "container": "platform-runtime",
      "release_configmap": "platform-release",
      "adapter": "personal-cloud"
    }
  ]
}
```

The current profile is [`runtime.json`](../../k3s/platform/runtime.json). `tools/service-catalog/catalog.py` writes a
row for each service made from a `[deployment]`; the platform's row and the Newsletter's `adapter` are kept by hand.

Adapters are `newsletter`, `personal-cloud`, `service` or `deployment`. `service` asks
`http://<deployment>:8080/healthz` (`SERVICES_ORIGIN`), which answers `service` (the deployment's name), `status`,
`source_sha` and `release_request_id` ([go-service](../../../packages/go-service/README.md) writes them); the Codex
gateway's `login_state` `invalid` reads as degraded. The generic deployment adapter reports unsupported business
capabilities and cannot invent image provenance. Newsletter (`NEWSLETTER_ORIGIN`) gets one credential,
`NEWSLETTER_MONITOR_TOKEN`. The local adapter uses `PLATFORM_RELEASE_REQUEST_ID` and the `build-info.json` beside the
program in its image. Kubernetes credentials use the standard projected Pod paths, or `KUBERNETES_TOKEN_FILE` and
`KUBERNETES_CA_FILE`.

Each service's release ConfigMap, part of what Flux applies, has `request_id`, `source_sha`, immutable full `image` and
`phase` (`activated`). An actual receipt also needs the process's independently reported build SHA/request ID and the
running pod's manifest digest. Release `ready` requires physical rollout completion, matching identity, publisher
activation, healthy process and resumed admission. A draining healthy process is `paused`; past unknown business
operations can make business health `degraded` while the current release is `ready`.

A dependency that fails gives a valid unavailable or unknown status; it does not stop the daemon or start business work
again. `platform identity` prints the baked source identity without any call.

`status_test.go` uses fake applications and a fake cluster, and `platform/faults/observation.fault.test.ts` runs the real
program while they hang, refuse or answer with nonsense. They do not prove live transport, credentials or the production
rollout.
