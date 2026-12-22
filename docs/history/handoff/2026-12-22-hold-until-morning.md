# One private application held until the morning

Branch: claude/hold-until-morning-1797923363
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22

`config/deploy.toml` holds one private application (its opaque unit) until 2026-12-22T13:00:00Z, so that the merges of
this night cannot restart it in the hours it must run undisturbed. Every other unit keeps being released. The first
Private lane run after that time releases it again; nothing else has to be done.

The entry has no effect once it has expired. The next change that touches the file removes it.

The owner lifted the hold on the same night, before it expired: releases no longer wait for quiet hours, and what a
release interrupts is run again.
