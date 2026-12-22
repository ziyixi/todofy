# The clean VPS drill brings Newsletter's settings itself

Branch: claude/project-thread-qtnp77
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

- **Seen:** since the drill became a required check, two runs (main 51139322496 and another branch) ended with
  `INSTALL_FAILED`: a new host reads Newsletter's settings from GitHub's public API without a credential, and the
  hosted runner's shared address was over that API's hourly limit.
- **Done:** the drill's copy of the bundle installs and pins the checkout's `newsletter/content-config` before the pod
  would ask GitHub (`tools/vps-bootstrap/drill/newsletter_settings.py`). `//newsletter/tests:drill_settings_test` runs
  that program on the engine and proves that nothing asks GitHub afterwards. Production's manifests are unchanged.
- **After the merge:** main's own drill passes. A branch whose drill failed this way merges main.
