# Home tiles for a second private application

Branch: claude/project-thread-xh47t6
Status: merged
Archived: 2026-12-07

## Done

- The `private` gitlink moves to the private commit that adds the second application's two tiles, its Worker and
  its bucket to the private Home catalogue. Home's next release reads them; their probes are public health paths
  outside Access on each tile's own host.
- The same pin carries that application's gateway entrypoint for apps in this account (proto `notes.v1`, added with
  its first binding later); its operations release deploys it before anything binds it.

## Evidence

- Private catalogue tests run through the pinned source on this branch's CI gate.
