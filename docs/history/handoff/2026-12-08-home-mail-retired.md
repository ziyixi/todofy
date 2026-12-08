# Home sends no mail

Branch: claude/project-thread-lcyq8r
Status: merged
Archived: 2026-12-08

## Done

- Why: the owner found Home's fallback mail noisy (three mails on 2026-12-08, the daily cap) and asked to turn it off.
- `dashboard/worker/src/alert-mail.ts`, its test and Bazel targets are gone; the tick no longer reads the mail
  conditions or calls Resend, and `outboundPerTick()` no longer counts a mail (39). `ItemStore.briefReads()`, used
  only by the mail, is gone. The HomeState document `alert_mail` stays in storage untouched; nothing reads it.
- `ALERT_MAIL_API_KEY` and `ALERT_MAIL_FROM` stay declared (app.toml, env.ts, release inputs) so a release accepts the
  Worker's existing values; nothing reads them. Design §5.6 and setup say so.
- The earlier follow-up `home-fallback-mail-acceptance.md` is archived as abandoned.

## After merge

- Home ships with the next private-lane release; after that the tick log has no `alert_mail` field and no mail goes
  out (the next one could otherwise have gone at 00:00 UTC).
