# Newsletter retrieval follow-ups: first natural run

Branch: none
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21
Area: newsletter
Check: owner: observe first natural Newsletter run with updated retrieval settings

## Done

Newsletter retrieval follow-ups from branch `claude/newsletter-followups` (based on `07dbfab7`); the branch head is an
ancestor of `main` since the merge of 2026-11-07, so the branch itself needs no handoff file. The work holds mapped
node items rather than whole spans to per-attempt budgets; adds `Run.must_know_candidates` (`搜集标为必知`) and notes
when the Wikipedia reference page is read early; keeps Law and crime and International relations in the reference;
reads Nature and Nature Machine Intelligence via Crossref by ISSN (papers with abstracts only,
[sources](../../../newsletter/docs/content-config.md#研究员订阅源)). Main publication ships the Newsletter image under the
drain contract, console Worker, and unchanged todofy Worker before publishing the two content-config registry entries.

## Remaining

Verify on the first natural run after landing.

## Disposition

The outstanding checks moved to `handoff/newsletter-live-checks.md`. Consolidation does not establish live acceptance.
