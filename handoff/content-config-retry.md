# Newsletter Content Config: retry 5xx job listings

Branch: none
Status: follow-up
Updated: 2026-12-03

## Remaining

`Newsletter Content Config` fails on main pushes that change no content: its engine search walks back over many CI
runs to the last Newsletter image publish, and GitHub's jobs listing for one heavy run times out (HTTP 502). Nothing
is published either way; a bounded retry on 5xx in `newsletter/scripts/publish_content_config.py` would fix it.

## After release

The change that adds the retry archives this file.
