# Systemd observer policy

Only the credential-free `systemd-snapshot` init container uses
`personal-cloud-systemd-observer-v1`. The main observer retains its runtime default
profile. UID, capabilities, seccomp, read-only root and mounts remain unchanged.

The baseline was taken from the exact dependency selected by
[K3s v1.37.1+k3s1](https://github.com/k3s-io/k3s/blob/v1.37.1%2Bk3s1/go.mod):
`github.com/k3s-io/containerd/v2 v2.3.4-k3s1`.
Its [AppArmor defaultTemplate](https://github.com/k3s-io/containerd/blob/v2.3.4-k3s1/contrib/apparmor/template.go)
has source SHA256 `f5bef9dd4d785a27aa00b421862c68de973f19bb5b36dd39f4a5d2dd35ac2683`.
A later K3s bump does not move it: a changed profile is a host policy update of its own (below).
This file selects its Ubuntu rootful variant: ABI 3.0, `tunables/global`,
`abstractions/base`, unconfined manager and no RootlessKit. The profile remains
confined; the `unconfined` signal peer refers to the host process.
Apache-2.0 attribution is retained and [LICENSE](LICENSE) is included.

The only added permissions are system-bus sends of `Hello`,
PolicyKit `CheckAuthorization`, systemd `GetUnit`, and `Properties.Get` on six
fixed unit paths: K3s, SSH, the SSH tunnel's connector, and the platform connector's
single unit (hosts installed before its A/B slots) and its two slot instances
`cloudflared-platform@a.service` and `@b.service`. There are no receive, bind or eavesdrop grants. Requested replies
are implicit under the [D-Bus daemon's AppArmor rules](https://dbus.freedesktop.org/doc/dbus-daemon.1.html#AppArmor).

AppArmor checks interface, member and object path, **not message arguments**.
The kernel policy therefore permits reading any property on these six objects,
and `GetUnit` accepts any unit-name argument. The application selects only
`LoadState` and `ActiveState` for its four aliases. It still checks noninteractive
Polkit denial of management actions and reports `unknown` if it cannot establish
the expected boundary. No mutation is attempted.

Ubuntu 24.04 must already provide enabled AppArmor, the standard
`apparmor.service`, `/usr/sbin/apparmor_parser`, `abi/3.0`, `tunables/global`,
and `abstractions/base`. No Python package, daemon, host account or additional
privilege is installed. Initial VPS bootstrap preflights and loads this same
profile before applying the runtime. Its root-owned file in `/etc/apparmor.d/`
is loaded again by the existing OS service after reboot.

The controlled profile-only installer accepts only the compiled policy checksum, validates ownership and paths, and checks enforce mode. A matching retry reuses managed bytes; a file holding a release this one supersedes (`SUPERSEDED_SHA256` in `tools/vps-bootstrap/observer_policy.py`) is replaced in place and reloaded; any other state is refused. Host policy updates require separate owner authorization before a manifest can reference the profile.

A fresh install loads the current release. An installed host keeps the release it has until the owner runs
[recovery](../../docs/rebuild.md#宿主入口或运行资源损坏), the [converge](../../docs/rebuild.md#宿主组件收敛) (or the
profile-only installer) with a bundle that carries the new one; no release or deploy changes host policy. `platform/tests/observer/test_systemd.py` checks that the profile's
`Properties.Get` objects are exactly the units the probe reads, so a new probed unit cannot ship without its grant.

`//platform:apparmor_test` needs Linux x86-64 with glibc 2.38 or newer. Bazel fetches the
Ubuntu 24.04 AppArmor package pinned by SHA-256 in [MODULE.bazel](../../MODULE.bazel). The test uses its
parser, configuration, includes and ABI 4.0 kernel feature set with `--skip-kernel-load --skip-cache`.
The policy still declares ABI 3.0. No host AppArmor installation or kernel access is needed to compile it.
Synthetic installer tests do not prove
host loading, D-Bus access or Fleet receipts. Acceptance additionally needs a
natural observer run, matching image identity, successful snapshot read, safe
Polkit result and all four system-daemon states in Fleet/Home.
