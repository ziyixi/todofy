# Update the private component pin for balanced test shards

Branch: claude/project-thread-ckix7m
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Advance the pointer to the private change that spreads the private tests evenly over up to six runners. The selected
tests are the same. The rest of the CI speed work follows in its own pull request.

## Evidence

97 shard logs of 2026-12-20 and 2026-12-21: a shard's test step took 583 s at the median, and the three shards of one
run took 339, 406 and 702 s. Compare the next pins' shard times after this merges.
