# Books oversized picture requests

Branch: codex/books-upload-rejection
Status: merged
Updated: 2026-12-23
Archived: 2026-12-23
Area: books

## Done

- The converter route refuses an excessive Content-Length before reading the picture. The local HTTP test now leaves the body open after one byte and checks that the refusal comes immediately.
- The existing workerd probe also receives a whole synthetic picture, derives the length from the bytes it read and passes it to the unchanged Books route. Both complete fixtures have the same valid JPEG frame header.
- A 1,500,000-byte picture reaches the synthetic reader. The full picture one byte over and the unfinished upload both get HTTP 400, BAD_REQUEST and the expected picture length message. The existing lease check, malformed frame cases, zero model calls and empty reading cache on refusal stay covered.

## Evidence

- The old runtime test once failed writing the oversized body with EPIPE, before it could check the response. Three isolated runs of that version passed, so a rerun alone could miss the race.
- An initial complete-picture probe also rejected the size-limit control. Sending the actual byte count from the probe made the control succeed. Both boundary cases passed five consecutive uncached runs.
- With test-result caching disabled, `//books:check` passed 19 of 20 targets including all 50 workerd tests. The only failure was an unnecessary type assertion in the probe. After removing it, `//books/worker:lint` and `//books/worker:runtime_types_typecheck_test` passed. A final five runs of both boundary cases passed.

## Merge order

- Independent of the Books clock fixtures.

## After release

- Test-only change. No production action is required.
