# The rebuild drill and its first five apps

Branch: claude/project-thread-sd7xit
Status: merged
Updated: 2026-12-22
Archived: 2026-12-22
Area: rebuild, backup, books, piano, api, traces, money

## Done

- `//tools/rebuild-drill:drill` runs every Worker in one local account against a loopback Dropbox: fill, back up, delete
  the account, start a new one, connect Dropbox three hours later, compare every row. Synthetic data only.
- Books, Piano, Programs (`api`), Traces and Money are in it. What it found, and what changed:
  - `storeHost` stopped looking for a copy an hour after an object's start, and Dropbox is always connected later than
    that. An empty store now goes on asking while it serves, and restores the copy when it comes.
  - Rows that came before the copy are kept, the status names the older backup that waits, and the owner's restore puts
    it in their place after a backup of them.
  - A damaged newest copy is passed over for the one before it.
  - A Piano device that sent what it held, and the first archived day of Traces, kept the old data from coming back. Both
    wait now.
  - Money had its own copy of the backup code and waited for a person after a loss, while the next daily hand-over would
    have closed the store to the old ledger. It restores itself like the others.
- An app asks every five minutes on its object's first day, no longer once an hour.

## Checks

- The checks of the pull request. No restore of real data was made here: Storage's monthly drill reads the real copies.
- After the release: the four new apps' first second copies (`handoff/rebuild-drill.md`).
