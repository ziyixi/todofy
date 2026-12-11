# Let a recipe read SEC filings on their public instant

Branch: claude/project-thread-6nqoll
Status: in-progress
Updated: 2026-12-11

## Done

- SDK 2.10.0 recipe key `sec_clock: acceptance|public` (default `acceptance`, unchanged). `public` wraps the dataset
  version in `materialize.PublicSecFilings`: the SEC filing families (`release_documents`, `extraction_facts`,
  `sec_item1_embeddings`, `sec_8k_events`, `sec_filing_diffs`) hold each row's public instant from contract
  research-clock-v1 in `accepted_at`, so the frozen 2.8.4 feature builders (whose source is hashed and golden-pinned)
  stop reading a filing accepted the evening before an EDGAR-closed NYSE session one session early.
- Only opted-in recipes change hashes: the anchor spec gains `sec_clock` and every group's merged params gain
  `_sec_clock` only when it is `public`; the default recipe and every golden stay byte-identical.
- `clocks.sec_public_instants` (vectorised, infers a missing filing date by EDGAR's general rule) and
  `clocks.new_york_text`; `tests/test_sec_clock.py` (Columbus Day 2025 8-K: acceptance reads it Friday, public
  Monday); `test_clock_contract.py` runs every exported case through the view; `clock_reads.json` registers
  `materialize.PublicSecFilings._public`.

## Next

- Merge after CI, then switch the private application's default recipe to `sec_clock: public` and pin it.
