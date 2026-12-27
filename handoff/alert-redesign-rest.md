# Alert redesign: the two changes that are left

Updated: 2026-12-26
Area: dashboard, newsletter, ops
Check: agent: both changes below are merged and released, and no `GuardLevel` is left in `proto/`

Home's brake, the plan switch and undo are gone. Two changes remain; each is its own work.

1. **The newsletter's settings through Flux**, in three pull requests (plus a separate proto retirement PR). First
   (done) a job in `settings.yml` publishes the settings as a signed OCI artifact `settings-newsletter`, which a Flux
   `OCIRepository` and `Kustomization` bring to a ConfigMap under a narrow role. Second (done), the engine reads the
   mounted ConfigMap and falls back to the newest run's frozen settings, and `content-config.yml` with its publisher,
   Pod and old poller signals are gone (release outside 05:00 to 09:00 Pacific; owner waived waiting for natural
   editions on 2026-12-26). Next, once production confirms reading the ConfigMap, the old volume `newsletter-config`,
   admission claim and `published` branch go, and a separate proto PR retires the old-only fields. `platform/flux/controllers/access.yaml` is on the owner's list of guarded paths.
2. **The last old fields.** The `guard` field that every app still answers with its normal value, `GuardState`,
   `GuardLevel` and Home's `NO_GUARD` (`dashboard/worker/src/ops-client.ts`), one release after Home accepts a status
   without it. With it go the empty tables `ops_guard` and `ops_job_runs` of Mail Hero's and Todofy's objects and the
   `guard_*` rows of Watch and Mailsort. The retired fields that `dashboard/worker/src/ops-policy.ts` still takes, with their fixture and test: the
   generator writes none of them. The old severity words on Mail Hero's page and in documents, and the tools in
   `.claude/settings.json` that no longer exist.

Not part of this and to be kept: the routes of the other model provider, Batch code, `agent_inbox`, ChatGPT sign-in and
the `codex/*` guard.
