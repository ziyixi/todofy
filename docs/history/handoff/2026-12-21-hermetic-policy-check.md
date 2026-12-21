# hermetic policy check

Branch: fix/bazel-hermetic-apparmor-newsletter-recall
Status: merged
Updated: 2026-12-21
Archived: 2026-12-21

## Done

Pin the Linux x86-64 policy compiler and includes. Isolate prompt test directories. Resolve the browser extension builder from its execution platform only.

## Remaining

Check the final branch gate before merging.

## Merge order

Independent public change.

## Evidence

The original cross-build action still selected the target-platform esbuild package. Removing the duplicate input eliminated it from the action query.
Both extension ZIPs have the same SHA-256 across native and Linux-target builds. The Linux policy test cross-built and 32 local test targets passed without cached results.

## After release

Confirm native policy compilation and the WebKit check in CI. No host policy update is required.
