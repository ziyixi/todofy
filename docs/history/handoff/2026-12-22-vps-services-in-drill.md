# Every VPS service starts in the clean-host drill

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Why

On 2026-12-22 the Codex gateway's release ended at its start: a setting had the name of a variable Kubernetes sets in
every Pod. Its unit tests, fault tests and image test had all passed, because none of them runs the program in a cluster.
The clean-host drill does have a real cluster, but started only Newsletter and the platform there.

## Done

- `tools/vps-bootstrap/drill/services_drill.py`: after the Flux phase, each other directory of `platform/k3s` with a
  `release.properties` is applied from its generated manifest with this commit's image. It must become ready, its jobs
  must succeed, and its Pod must go within a minute of being told to stop.
- The workflow builds the image of every one of these directories, so a new service is in from its first commit, and
  runs when one of the services changes.
- The drill's registry serves two services' images from one repository, and its Storage stand-in opens a second, empty
  namespace for the KV store's key.

## After the merge

`main`'s own drill run is green and its line for the phase `services` counts three services and two jobs.
