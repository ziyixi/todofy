# Rules registry: a cap and a weekly, owner-picked intake

Branch: claude/project-thread-6faycw
Status: merged
Updated: 2026-12-15
Archived: 2026-12-15

## Done

- `tools/rules/rules.toml` has `max_rules = 30`; `test_rules_registry.py` fails when the entries go over it or the
  file gains another top-level key. Rule RULES says how to make room (remove a stale rule or merge two; only the
  owner raises the cap).
- Root AGENTS.md: every final report ends with a 「规则候选」 line after 「超出范围的建议」, usually 「无」; a
  non-「无」 line goes into the pull request description, and sessions in the Claude project also hand it to the
  project's coordinator. A new rule is added only when the owner's task needs it or the owner picked it from the
  weekly audit's proposals.
- [Rules audit](../docs/rules-audit.md): steps 9–11 gather candidates (pull request lines, the coordinator's kept
  list, mistakes that got past the checks, repeated branch failures, broken prose rules), weigh them against three
  conditions (hit twice or harm once; stable for months; checkable), propose at most two new rules and two removals
  or merges a week to the coordinator, and never edit the registry beyond correcting moved paths. The report tells
  the owner how many wait to be picked.
- The other weekly and daily runbooks (doc upkeep, dependency upgrades, CI health, branch hygiene) carry the
  「规则候选」 line next to their suggestions.

## Merge order

The private runbooks that carry the suggestions step got the same line in a private pull request of the same branch
name, merged first; it is documentation only, so this branch kept main's gitlink and the next pin carries it. The
weekly scheduled task was replaced with one whose prompt follows the new steps (the old one is switched off). The
first Monday run is covered by the open scheduled-audits follow-up.
