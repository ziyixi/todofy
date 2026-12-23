# Books oversized picture requests

Branch: codex/books-upload-rejection
Status: in-progress
Updated: 2026-12-23
Area: books

## Done

- Traced an upload that can still be writing to the local harness after the converter route has rejected its Content-Length.

## Remaining

- Exercise the same route with both an unfinished body and a full picture one byte over the limit.
- Keep the valid lease, rejection reason, absence of model calls and absence of cached readings under test.

## Merge order

- Compatible with the separate backup clock changes.

## Evidence

- The existing runtime case failed with write EPIPE during the oversize request.

## After release

- No production or service configuration changes.
