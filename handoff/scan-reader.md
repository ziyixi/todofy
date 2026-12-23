# Read scanned pages with Claude

Branch: codex/scan-reader
Status: in-progress
Updated: 2026-12-23
Area: books, books-convert

## Done

- Checked how the shelf saves each paid reading before it asks for a second opinion.

## Remaining

- Change the converter's picture size, read boxes in pixels and keep the converter's coordinates in thousandths.
- Test the two models through a fake Router, including interrupted review and billing.

## Merge order

- The Router already accepts pictures for both model families. No other branch is required.

## Evidence

- Local tests pending.

## After release

- Check the next new scan for accuracy and cost. Leave books already on the shelf as they are.
