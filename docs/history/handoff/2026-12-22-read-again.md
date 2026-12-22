# The release tools ask again after a provider's 5xx

Branch: claude/read-again-1797959186
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

On 2026-12-22 16:57Z GitHub answered one read of a release's preparation with 500. The release failed after 16 seconds,
Home warned, and the unit waited out the hour before the next try. `Api` in `tools/cloud-release/api.py` now asks a GET
that got 500, 502, 503, 504 or no answer again after 2 and after 8 seconds. A write is never sent twice, and any other
answer, a 404 included, counts at once as before.

The change is part of the Workers' release recipe but changes nothing they deploy, so it needs no `Release-All`.
