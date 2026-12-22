# One pin for the finished private changes

Branch: claude/train-4-1797927909
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

Moves the private pin once for five finished private changes, so that they need one CI round and one private release:
pages on the shared charts, exams for model calls, new test cases, data stores in two registrations, and releases that no
longer wait for a busy application ([its own note](2026-12-22-releases-do-not-wait.md)).

After the merge: the private lane releases every private application, the pages are looked at live, and the night's
download is complete or is run again.
