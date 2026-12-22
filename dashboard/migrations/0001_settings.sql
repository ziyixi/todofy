-- Settings Home reads at run time (dashboard/worker/src/settings.ts), so that a value changes without a release. One row
-- per setting: its body, the commit it came from and when it was written. The Settings workflow writes a row whenever
-- main brings another value, and every hour if the two differ. Nothing here is backed up: the repository holds it.
CREATE TABLE settings (
 name TEXT PRIMARY KEY,
 body TEXT NOT NULL,
 revision TEXT NOT NULL,
 updated_ms INTEGER NOT NULL
);
