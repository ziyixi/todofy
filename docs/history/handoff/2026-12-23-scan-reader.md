# Read scanned pages with Claude

Branch: codex/scan-reader
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: books, books-convert

## Done

- The converter sends grey JPEGs with at most 4,784 squares of 28 pixels, no side over 2,576 pixels and no file over
  1,500,000 bytes. If all three quality settings leave it too large, it draws the page a little smaller.
- The shelf checks the frame dimensions before calling the Router. Haiku reads the page and Sonnet reviews uncertain
  readings, both at low effort. The Worker converts pixels to thousandths of each side and clips boxes at the edges.
- Both interim and completed readings use the same key including effort. Review can resume without paying again for a
  completed Haiku reading. A change of prompt or model affects the next conversion only.

## Merge order

- The Router already accepts pictures on both routes. No change to its configuration or the converter API is needed.

## Evidence

- The previous Worker failed eight cases, including invalid pictures and unscaled coordinates on wide and narrow pages.
  The previous converter drew a 420 by 595 page at only 1,331 by 1,886 pixels. Raising the size alone made one synthetic
  black-and-white page 1,604,100 bytes even at the lowest JPEG quality.
- With test result caching off, all 14 scan cases, 61 Worker unit cases, 49 Worker runtime cases and 27 shelf fault
  cases passed on macOS. The interrupted review case recorded 850, then 1,700, then 2,550 synthetic microdollars, and
  left only the completed reading.
- Together, `//books:check` and `//books-convert:check` passed 29 targets on macOS. The converter's
  `container_test` was skipped. Its `test_service` and `fault_test` failed, and `test_turn` timed out, then failed when
  run alone. The converter subprocess stops before opening the input on this Mac. Running it with the Bazel
  interpreter reproduced a `ValueError` at the existing `resource.setrlimit(RLIMIT_AS, …)` call in `apart.py`.
  Check these targets on Linux.

## After release

- Check text, figure placement and cost on the next new scan. No actual model call or conversion of a book already on
  the shelf was run for these tests. The prices in the design are examples.
