# VPS bootstrap bundle

This tool prepares the public, immutable input of the one-time installer. After the install, services are released by
[Flux](../../platform/flux/README.md) and nothing here runs again. Configuration and recovery limits are documented in
[rebuild](../../docs/rebuild.md).

<a id="prepare-locally"></a>

## Build the public bundle

From the repository root, use the exact tested source SHA and published image digests:

```sh
bazel build //platform:bootstrap_bundle \
  --embed_label=<verified-full-source-sha> \
  --define=TODOFY_NEWSLETTER_IMAGE=ghcr.io/<owner>/<repository>-newsletter@sha256:<digest> \
  --define=TODOFY_PLATFORM_IMAGE=ghcr.io/<owner>/<repository>-platform@sha256:<digest>
```

Both images are required. The validators reject foreign repositories, mutable tags, partial digests and invalid source identities. The rule uses the declared public profile, reviewed YAML, AppArmor policy, installer sources and fixed kubectl; it does not read host credentials, apply resources or contact the VPS.

The resulting directory contains the rendered foundation (it ends with the namespace's [workload admission policy](../../platform/k3s/admission/README.md) and its binding, rewritten to the configured namespace), Newsletter's and Platform's own manifests at this commit, Flux's controllers and releases, allowed setting names, pinned versions, K3s's unit and configuration, and stdlib installer modules. `manifest.json` binds their bytes to the source SHA and image references. These checksums establish internal consistency. Actions uploads the same directory through `package-vps`.

## Installer contract

The supported host is Ubuntu 24.04 Linux amd64 with its existing Python stdlib, systemd, network prerequisites and enabled AppArmor parser/includes. No application Python runtime and no tunnel connector is installed on the host: the cluster's own connector carries every hostname. The K3s and image versions/checksums come from the reviewed bundle and [versions.json](../../platform/versions.json). Tunnel transport also needs its documented outbound connectivity.

Host installation and recovery require the owner's separate authorization and controlled runbook. The public bundle contains no credentials or private state. Private inputs remain outside Git, images and logs; their shape and independent-token checks are enforced by `config.py` and generated `allowedkeys.json`. They cannot override controlled paths, release identities, service URLs or loader variables.

The installer preserves the stopped source state, creates only its declared services/resources, and refuses foreign managed files or nonempty conflicting destinations. The existing SSH connector stays outside its scope. The separately authorized native Actions identity manages cluster-scoped resources; its handoff belongs to the private runbook.

On a new disk, before any workload starts, the installer runs the daily backup CronJob's pod once as the Job
`platform-restore` (`platform restore`): when Newsletter's database is absent, the newest complete
[off-site backup](../../storage/docs/vps-backup.md) is downloaded, checked and rebuilt in place (`state_restore`
`restored`); with no backup recorded it starts empty (`nothing_recorded`); with a database present, migrated or kept, it
reads nothing (`current`). A try that fails prints its code as `state_restore`. On `list_refused` (Storage has no Dropbox
connected yet, or was released with another Fleet report key) and `storage_unreachable` (Storage is not released yet) the
installer asks again every minute, so connecting Dropbox meanwhile is all it takes; any other code, or an hour of these,
stops the install before Newsletter starts (`STATE_RESTORE_FAILED`), and the same command goes on from there.

A restored database takes only the settings it ran with: `vps.newsletter_env` must be live, with the old mail provider,
sender and recipient. With the example's mock settings the installer stops before it starts the engine
(`RESTORED_NEWSLETTER_NEEDS_LIVE_SETTINGS`); correct the private file and run the same command again. With another
sender or recipient the engine refuses to start and the install stops at its rollout.

The installer then starts Newsletter and Platform from the bundle, with Newsletter's daily trigger suspended, and
applies Flux's controllers and releases last (`flux` `applied`). From then on Flux applies whatever Deploy published for
each service, Newsletter and Platform included, which also starts the daily trigger. Until Deploy has published a
service's artifact its release waits, and the installed one keeps running.

## Fixed node address and DNS

`node_address.py` owns the reviewed fixed address, dummy interface, K3s dependency and explicit resolver set. Neither the API address nor cluster DNS depends on DHCP. It checks existing network/configuration ownership before changes, and waits for the Node address, API EndpointSlice, in-Pod API access and DNS observations. The exact constants and accepted prior templates live in that module; the public documentation does not duplicate them.

A matching retry verifies existing state. The explicit rollback restores the prior reviewed configuration; it does not discard application state. A failed or partial migration stops for review. See [host address recovery](../../docs/rebuild.md#主机地址变化).

## Recovery boundaries

A completion marker binds one exact public bundle. Repeating that completed bundle reports `already_initialized`; a
different one refuses (`BOOTSTRAP_ALREADY_INITIALIZED_DIFFERENT_BUNDLE`). An incomplete retry keeps the same input and checkpoint. Neither
path forces unknown deliveries complete, deletes old state or starts a retired Compose stack.

There is no second program for an installed host:

- the cluster's objects come back from Flux: it applies each service's last published artifact again every 10 minutes;
- K3s moves with [its own upgrade Job](../../platform/flux/README.md#k3s);
- a host that lost its disk is [installed again](../../docs/rebuild.md#5-一次性安装-vps) and restores its state as above;
- the [observer's AppArmor profile](../../platform/apparmor/README.md) is a host file, so a changed one reaches the
  host only with an install.

Optional diagnostics use a distinct restricted reader identity. Read access does not authorize deployment, host changes or credential redistribution.

## Checks

```sh
bazel test //tools/vps-bootstrap:check //platform/tests:tests
```

Synthetic tests cover ownership refusal, partial copies, the bundle's contents, retry checkpoints and restoring state. They do not establish live Tunnel connectivity, provider authentication, restored data completeness or successful delivery. The [clean-host drill](drill/README.md) installs the bundle on a throwaway machine; the AppArmor parser check compiles the policy without loading it.
