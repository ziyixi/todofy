# Newsletter Content Config: retry 5xx job listings

Branch: none
Status: follow-up
Updated: 2026-12-03

## Done

`Newsletter Content Config` failed on main pushes that change no content: its engine search walks back over many CI
runs to the last Newsletter image publish, and GitHub's jobs listing for one heavy run timed out (HTTP 502). Nothing
was published either way. Since #225 it retries its GitHub reads (GET only, 3 attempts, 50-job pages).

## Remaining

Its runs after main pushes should succeed or skip without a 5xx failure; check the next week's runs, then archive
this file.
