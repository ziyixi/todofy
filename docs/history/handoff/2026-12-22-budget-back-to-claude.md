# The model budget fits the Claude callers again

Branch: claude/project-thread-cwpik0
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

On 2026-12-22 the owner moved the API callers from Claude to OpenAI at 11:16Z and back at 21:17Z. Only the Newsletter
runs on the Codex gateway. No provider code was removed either time.

- `model-router/settings/budget.json`: from January the Claude stop is 100 again (it was 10 for ten hours), the OpenAI
  stop 15, and the batch caller yields at 85 dollars of Claude spend. The total stays 100 and no caller's cap changes.
  December kept its own amounts all along.
- Without this change January would have stopped every Claude call at 10 dollars, the archive's second reading of
  2027-01-01 included.
- Mailsort and Todofy went back to their Claude models on their own settings pages at 21:20Z.

After the merge: the Settings workflow pushes the file, and the Router's usage page shows a Claude limit of 100 from
January on.
