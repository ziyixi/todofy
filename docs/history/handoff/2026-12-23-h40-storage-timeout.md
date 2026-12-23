# Resume second copies after an unresponsive bucket write

Branch: codex/h40-storage-timeout
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23

Both second-copy jobs bound each bucket call to two minutes. They share the existing streaming part writer,
which stops waiting for a blocked pipe or its digest after a dependency timeout. Other errors still follow
the byte-count and checksum path. The stored cursor advances only when a part is confirmed.

Before repair both synthetic unit cases still showed zero errors at the deadline, and a fault injected into
the running bundle left the alarm waiting. The same cases now record one failure at the original cursor.
Restoring the bucket completes the same copy. All 19 fresh Storage and handoff targets passed, including
the browser and the Worker using only synthetic data. Observe normal release and backup checks. No real data
or retention changes are involved.
