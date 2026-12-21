# hermetic policy check

Branch: fix/bazel-hermetic-apparmor-newsletter-recall
Status: in-progress
Updated: 2026-12-21

## Done

Pin the Linux x86-64 policy compiler and includes. Isolate prompt test directories. Resolve the browser extension builder from its execution platform only.

## Remaining

Verify package integrity, extension inputs and the native Linux and browser checks.

## Merge order

Independent public change.

## Evidence

The original cross-build action still selected the target-platform esbuild package. Removing the duplicate input eliminated it from the action query.

## After release

Confirm native policy compilation and the WebKit check in CI. No host policy update is required.
