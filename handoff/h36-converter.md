# Keep page content and bound converter work

Branch: codex/h36-converter
Status: in-progress
Updated: 2026-12-23
Area: books-convert, books

## Done

Confirmed the branch starts after the scan reading and review changes. Reviewed the converter's and shelf's rules, the earlier draft and synthetic reproductions. The shelf call budget is already declared and covered by an existing test.

## Remaining

Reproduce the reported conversion, cleanup and deadline failures using invented pages. Preserve scan dimensions, draft reuse, model selection, billing, the conversion process guard and the shelf contract. Carry only aggregate loss counts into the service log.

## Merge order

The earlier scanned-page work must remain in the base. This change uses no production resource or model call.

## Evidence

Local verification will use the existing Bazel targets and synthetic inputs. External comparison materials are unavailable.

## After release

Check the usual gate and reconciliation. No live book conversion is part of this work.
