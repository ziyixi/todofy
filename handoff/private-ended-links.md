# Pin a private application's reading of ended links

Branch: claude/project-thread-06irc5
Status: in-progress
Updated: 2026-12-14

## Done

- The query proto `graph.query.v1`'s `GraphEdge` gains two optional fields: `ended` (a refuting link whose evidence says the
  relation held and then ended, not that it never held) and `ended_year` (the year it ended, when known). The Personal
  MCP passes them on (it reads answers leniently, so either side may deploy first) and its tool text and skill say how
  to read them.
- The private gitlink points at the private branch that fills these fields and shows such links as ended rather than
  denied (details in the private repository's handoff file).

## Remaining

- Merge the private PR, point the gitlink at its squash merge commit, archive this file, merge.

## Merge order

After the private PR.
