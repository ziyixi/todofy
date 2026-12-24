# What a review of the December merges left: releases, storage, server, shelf apps, traces

Branch: claude/project-thread-6e3a5p
Status: merged
Updated: 2026-12-24
Archived: 2026-12-24
Area: deploy-state, dashboard, storage, fleet, books, books-convert, money, piano, traces, service-catalog, workerd-cpu

About forty small faults, each fixed with a test, then read by a second agent who tried to break the change.

- **Releases:** an application that the newest release left unchanged keeps its row; the attempts of a release come from the
  failures Deploy counted; a failed run of the other lane waits from its end. Home's hourly bars put a tick's reading into the
  hour it came in.
- **Storage and Fleet:** the trash and the server's jobs are shown from complete lists (`max_items` 320, 700 runs a job); a
  job with its own record is shown by it, not by the hourly looks; no cleanup starts for a namespace at rest; an app's own
  cleanup plan names a folder of its own namespace.
- **Books, Money, Piano:** the converter gives a book back when it is stopped, five times at no cost and then as a try; the
  Money page reads its rows again when past days were replaced (`Ledger.update_time`); a score's newer title and a deletion
  that waited survive a restore, with two devices too.
- **Traces:** a request that ran over midnight, or came in two exports, opens as itself.
- **Checks:** a Worker that uses a plugin's package without the plugin is refused. The CPU bounds come from what GitHub's
  runners read, not from the free plan's 10 ms (`tools/workerd-cpu/README.md`).

Left on purpose: the join of a trace's work by step (traces-3) waits until the Workers export their traces and real cases
can be seen. Not tried on the live system before the merge.
