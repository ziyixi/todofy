# Pin a private application's reading of ended links

Branch: claude/project-thread-06irc5
Status: merged
Updated: 2026-12-14
Archived: 2026-12-14

## Done

- The query proto `graph.query.v1`'s `GraphEdge` gains two optional fields: `ended` (a refuting link whose evidence
  says the relation held and then ended, not that it never held) and `ended_year` (the year it ended, when known).
  The Personal MCP passes them on (it reads answers leniently, so either side may deploy first) and its tool text
  and skill say how to read them.
- The private gitlink moves to the private squash merge commit of the change that fills these fields and shows such
  links as ended rather than denied (details in the private repository's handoff file).

## Remaining

- None in this repository; the private release follows the merge through the Private lane.

## Merge order

After the private PR.

## Evidence

- The pin run at the private branch head: private plan and all three private test shards green (shard 1 after one
  re-run: its first attempt stopped installing Chromium's system packages when the runner's apt source answered 403);
  public Bazel jobs green; only the checks that need the private commit on the private main failed.
