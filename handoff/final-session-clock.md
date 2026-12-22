# Align the prospective macro row with its next-session decision

Branch: fix/macro-store-tail-next-session-clock
Status: in-progress
Updated: 2026-12-21

## Work

Use the effective final decision instant when reusing macro data. Check historical bytes and compare direct, preloaded and precomputed final rows against the same frozen inputs.
