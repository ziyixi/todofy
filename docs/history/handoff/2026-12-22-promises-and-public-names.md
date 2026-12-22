# Two checks: promises kept across requests, and private words in public names

Branch: claude/project-thread-njagry
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The owner picked both from the 2026-12-21 rules audit.

## Done

- Rule LINT-TS gains `house/no-shared-promise` (`tools/config/shared-promise.mjs`, in the `worker` preset). It reports a
  promise that a module's or factory's variable, `Map`, `Set`, array or object keeps for later requests. workerd ends a
  request once its caller has gone, and what that request started then never settles for the others: the sign-in outage of
  2026-12-20 (#848) and the Router's admission reads (#951). Run over the code before those two fixes, the rule finds both.
  Today's code has two explained exceptions (a Durable Object, whose requests share one context, and Web Crypto in memory),
  and the Recall extension turns the rule off, since a browser runs it. No ledger was needed.
- Rule PUBLIC-NAMES (`tools/bazel/ci/public_names.py`), the registry's 30th entry of at most 30. The Private Bazel plan job
  judges a branch's name and its open pull requests' titles against words that only the private repository lists. Over the
  last 800 pull requests it finds 23, each a real one, and none of Renovate's; one open branch older than the rule is excused.

## Limits

- The lint rule needs types, so it covers TypeScript on the `worker` preset, not the private repository's `.mjs` gateways.
- A pull request opened after its last push has started checking is judged only by its branch name; the weekly rules
  audit reads the titles that landed on `main`.

## Merge order

The private change with the word list, then this one with its pin. This branch's own pin already carries the list.

## Evidence

The rule's and the script's own tests, the lints of every Worker, the workflow tests and the registry test pass locally
under Bazel. After the merge, check that `main`'s newest run with this commit is green.
