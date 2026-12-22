# Host converge v1 (retired)

How GitHub once asked root on the VPS host, through the release daemon, to move K3s and the host's connector to their
pinned builds. Nothing runs it any more: K3s's own upgrade image moves K3s
([platform/flux](../../platform/flux/README.md#k3s)), and the tunnel's connector runs in the cluster.

The fixtures stay as long as the messages they are examples of (`HostIntent`, `HostConverge` and `NodeStatus.host` in
`platform.runtime.v1`, the host agent's status in `fleet.telemetry.v1`): `//proto/test/python:test_platform_runtime`
reads them, and Fleet still accepts them from an observer that has not been released again. The change that removes the
messages removes this directory.
