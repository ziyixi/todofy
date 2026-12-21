-- Settings the Worker reads at run time (model-router/worker/src/settings.ts), so that a value changes without a release.
-- One row per setting: its JSON body as committed under model-router/settings/, the commit it came from and when it was
-- written. The Settings workflow writes a row whenever its file changes on main, and every hour if the two differ, so the
-- budget below is only what holds until its first run on a new database. Nothing here is backed up: the repository
-- holds it. (No semicolon in these comments: test/runtime-harness.ts splits a migration on them.)
CREATE TABLE IF NOT EXISTS settings (
 name TEXT PRIMARY KEY,
 body TEXT NOT NULL,
 revision TEXT NOT NULL,
 updated_ms INTEGER NOT NULL
);
INSERT OR IGNORE INTO settings (name, body, revision, updated_ms) VALUES (
 'budget',
 '{"total_usd":110,"providers":{"anthropic":100,"openai":15,"gemini":5},"callers":{"newsletter":{"cap_usd":15,"inflight":24,"per_call_usd":0.25,"counted_from":"2026-12-11T13:21:00Z"},"private-jobs":{"cap_usd":60,"inflight":2,"per_call_usd":0.5,"yield_anthropic_usd":85},"private-app":{"cap_usd":8,"inflight":2,"per_call_usd":1},"todofy":{"cap_usd":5,"inflight":4,"per_call_usd":0.1,"counted_from":"2026-12-11T13:21:00Z"},"mailsort":{"cap_usd":5,"inflight":4,"per_call_usd":0.05,"counted_from":"2026-12-11T13:21:00Z"},"console":{"cap_usd":2,"inflight":2,"per_call_usd":0.5}},"months":{"2026-12":{"total_usd":120,"providers":{"anthropic":115,"openai":60},"callers":{"private-jobs":{"cap_usd":60,"yield_anthropic_usd":95}}}}}',
 '',
 0
);
