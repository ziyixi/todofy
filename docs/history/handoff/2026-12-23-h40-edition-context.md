# Keep offline editions local and name missing reminder sources

Branch: codex/h40-edition-context
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

The documented offline sample starts with the deployment defaults without creating an archive.
Live mode retains the relay requirement. The console uses the same switch. A partial reminder response now
names the missing source. When neither the mail report nor the task list was read, the result is unavailable.

One startup test and three partial-source cases failed before the change. All seven focused targets passed.
The broader run passed 15 targets directly. On macOS the fault harness reached the directory guard with
a symlink in the temporary path. The same Bazel fault suite passed with the canonical temporary parent
(`--run_under='/usr/bin/env TMPDIR=/private/tmp'`). The container check needs Linux.
Use normal release evidence. No real mail, notes or models were accessed.
