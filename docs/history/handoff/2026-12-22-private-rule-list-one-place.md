# A private application's rule list has one place

Branch: claude/project-thread-8zslh9
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

The private pin removes the copy of a rule list that an image carried: its jobs read the list Flux writes from the
private `main`, and keep the last one they used. The record is in the private repository's handoff.

- [ci-cd.md](../../ci-cd.md#settings) names this group with the others; AGENTS.md says what a pushed setting is and that
  access, permissions and security stay with the code.
- [rebuild.md](../../rebuild.md) applies `private/k3s/flux` before the private applications' first release, because some
  jobs wait for their settings.

After the merge: Private administration, `k3s-apply` of `private/k3s/flux`, for the narrower account and the label.
