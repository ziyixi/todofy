# The storage page and its daily history

Branch: claude/project-thread-dwcl5y
Status: merged
Archived: 2026-12-22

One part of the owner UI redesign approved on 2026-12-22: 存储 in the 个人控制台 suite.

## Done

- The console is its own bundle, `storage/web` (plain DOM on the shared charts, kit and shell packages), served as
  static assets; the page the Worker used to write is gone. 概览 is where the space goes, a cell for each second copy
  and day, what was written each day and how long the space lasts; 密钥 and 活动 keep what they did. Everything opens
  one window, its chart first, whose address says what it shows ([README](../../../storage/README.md#owner-console-and-counters)).
- `write_days` keeps what was written into each namespace on each UTC day, whichever way it came, and which writes did
  not go through. The overview carries 28 days and the restore drills' results; `ListNamespaceDays` reads one
  namespace's last 90. The backup's schema is version 4; an older backup still restores.
- The requests and failures of the three keys the deployment derives are shown; the console used to drop them.

## After the release

- The days before the release hold only what the keys' counts and the listed backups still show, and are drawn apart;
  the note under 每天写入 says from which day every write is counted.
- The daily totals (`namespace_days`) begin with the release that added them, so 空间还够多久 gives a time only after a
  few days.
