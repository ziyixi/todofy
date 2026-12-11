# Code-change items fixed without the owner: acceptance

Branch: none
Status: follow-up
Updated: 2026-12-11

Home approves escalated code changes by the private policy and a scheduled fix run in the owner's project takes them
(design: `dashboard/docs/design.md` §11, approval by the policy). Still to see on live data:

- The first fix-run window after the release: the open code-change items that waited for the owner are approved by
  the policy (`auto_approve` in their activity) and handed out; each ends merged, explained or failed, and a merge
  passed the fix-run gate in Private Bazel.
- The next full brief: `fixes` lists those outcomes, Duet names each in one plain line and asks nothing; no recovered
  item or infrastructure merge makes a read speak.
