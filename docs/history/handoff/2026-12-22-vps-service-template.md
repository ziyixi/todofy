# A new VPS service from one command

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

## Done

- `python3 tools/new_app.py <id> … --target vps` writes a Go service with its image, manifests, Flux release, CI and Deploy
  jobs and a fault test ([guide](../../service-kit.md#a-go-program)). `//tools/new-app:new_vps_app_test` makes one on a
  staged copy. A trial service was also made in a checkout and every check of the repository ran with it there: it found
  ten places that still knew the services by hand.
- Which services run on the VPS is read from `app.toml` everywhere: the image and deploy jobs, the release tools, the
  recorded state, the bootstrap, the agent index in `AGENTS.md`, Flux's list and the workloads the status API reports.
- `service_image` and `go_service_image` (`tools/service-kit/image.bzl`) make a service's image; one composite action
  builds any of them. `goservice.Main`, `Probe` and `Mux.Health` hold what each Go program had written for itself.
- The status API has one adapter, `service`, in place of one for each service.

## What to know

- The image jobs are called `<app> image` and the deploy jobs `<app> deploy`. `newsletter/scripts/publish_content_config.py`
  finds a released image by that name, so a content push waits until `main` has published an image under the new name.
- `newsletter` and `platform` keep hand-written jobs in `deploy.yml` (`vps_jobs.HAND_KEPT`): they have steps of their own.
- A new service's Flux release takes effect once Private administration applies `platform/flux/releases`.

## After the release

- Every VPS service is `ready` in the status API at the new commit, the KV store and the gateway through the `service`
  adapter; Deploy records each of them; the next content push finds its image.
