# One bounded read, and retired secrets

Branch: claude/project-thread-4vltdq
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Two clean-ups left over from the read of the whole repository. Neither changes what an app answers.

## Done

- **One bounded read**: the loop that reads a body up to a limit and cancels the rest was written 17 times in ten apps and
  the HTTP transcoder. It is now `proto/ts/read-capped.ts` (`@ziyixi/proto/read-capped`): `readCapped` answers null for a
  larger body, `readPrefix` its first bytes, `readCappedMessage` refuses a too large Content-Length unread. Every app keeps
  its own error for a null. The function is the Newsletter console's, which reads a byte stream straight into one buffer
  (half the CPU). The website's picture download keeps its own loop: a build script with two limits decided together.
- **Home's retired alert mail**: no code has read `ALERT_MAIL_API_KEY` and `ALERT_MAIL_FROM` since 2026-12-08. The workflows
  no longer pass them, `config/github-secrets.toml` lists them as retired, so Secrets sync deletes GitHub's copies, and
  each release of Home deletes them from its Worker (`Delete the retired mail's secrets` in `release-dashboard`).
- **`PLATFORM_DEPLOY_TOKEN`**: the VPS services' move to Flux stopped using it, but GitHub kept its copy, so every Secrets
  sync failed (`SECRETS_SYNC_UNMANAGED`). It is listed as retired too.

## After the merge

- Once a release of Home has deleted the two secrets, remove their declaration (`dashboard/app.toml`) and that step.
  While they are declared, a Worker with or without them passes.
- The next Secrets sync passes and removes the three names from GitHub. Their items in 1Password stay until the owner
  deletes them; nothing reads them.
