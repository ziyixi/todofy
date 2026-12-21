# Limit Bazel visibility to the packages using each target

Branch: codex/narrow-application-visibility
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Work

Limit the four reviewed applications’ public grants to their actual callers. Give root checks and release targets the same root-package access as the UI. Keep the two files consumed across repositories visible and preserve build, test and release dependencies.

## Evidence

Direct Bazel reverse dependencies across both repositories identified the consumers. The four owners had 84 public declarations against ceilings totaling 93. One explicit export remains for the two cross-repository inputs. The 802 target-to-caller package sets, 229 test labels and 6,114 release source labels match the base. All nine root check and release entries remain visible. Linux x86_64 image analysis and host-side analysis passed. Local Bazel ran `//platform:check //newsletter:check //todofy:check //website:check //handoff:check //.github/scripts:audit_test` without test-result caching. All host-compatible tests passed. The image, AppArmor and cluster integrations require Linux. The bilingual website fixture ran all four translation checks. Verify Linux CI and reconciliation after merge.
