# Design

One Worker (`piano.<zone>`) in front of one SQLite Durable Object (`PianoState`, "piano-v1") and one private R2 bucket.
The Worker checks every caller and moves files; the object decides. The server keeps things and joins what the devices
bring; it never looks into a score. Finding staves and bars, drawing, turning and counting are the page's work.

## The way of a piece

1. The page makes an ID and a place on the shelf (`CreatePiece`): a title, what the files are (one PDF, or pictures of the
   pages) and the size of each.
2. It sends the files, taken one right after the other as one, in parts of 16 MiB, each with its SHA-256
   (`PUT /upload/{piece}/{part}`). An upload that broke goes on with the parts the piece does not name yet.
3. `FinishUpload` makes it READY once every part is here. From then on any device fetches the files
   (`GET /files/{piece}`), all of them as one answer, and cuts them apart by their sizes.

## Storage

Every table is the owner's data and in every backup.

| Table | Holds |
| --- | --- |
| `pieces` | A row a piece: title, composer, files' sizes, state, metronome, repeats, bar numbers, place, times, the notes' revision |
| `parts` | The parts of its files, with their SHA-256 |
| `passages` | The passages the owner practises, with speed and rounds |
| `strokes` | The lines written on the score, a row a line, each with the staff system it belongs to |
| `practice_days` | Seconds a piece, device and day |
| `bar_counts` | Seconds of every bar, a row a piece and device |
| `leftovers` | Files to delete and when |
| `meta` | The schema's version and the store's name, which no backup holds: a new store has its own |

The bucket `piano-backups` holds `evidence/scores/{piece}/{part}`, the owner's files, and `backups/`, the daily backup.

The largest rows are far below the 2 MB a row may have: a line of 2000 points takes 32 KB at most, the seconds of 20,000
bars 220 KB, the sizes of 400 pictures 4 KB.

A place on a score (`Spot`) is a page and a point on it in ten-thousandths of the page's width. It stays true on every
screen, and when a later release finds the bars better.

## The API

`piano.ui.v1`, for the owner behind Access; the comments in `proto/piano/ui/v1/` say what each call does and refuses.
Files are no messages: the two paths above carry them (`piano_files_service.proto`), with the same login, Origin and CSRF
checks (`packages/worker-kit/src/file-parts.ts`). The entry programs call reaches both over the entrypoint `PianoApi`
([`programs/BUILD.bazel`](../programs/BUILD.bazel)), whose binding is the credential. A download has a strong `etag`, the SHA-256 over its parts' digests, and is not
kept by the browser, because the page keeps it in its own storage.

Everything else on the host is a file of the page, behind the login too. A path that names a file which is not there is
NOT_FOUND, never the page: a service worker would keep the page as the script it asked for. The service worker itself is
asked for again at every start; files under `/assets/` have their content in their name and are kept for good.

## How devices stay the same

Every device keeps a whole copy: the shelf, the notes and the files. It changes its own copy first and sends what changed
when it can, once or as often as it takes to hear an answer. So no change is a command to a server that must be there; each
one names what it makes:

- **A piece's fields**: the last change that arrives wins, field by field. Where it was open goes with when: the device
  that had it open last says so, however late its word comes.
- **Passages** have an ID the page made. The device that practised one last says where it is and how fast it goes, however
  late its word comes, and the larger number of rounds stays.
- **Lines** have one too and never change. One that is there already is left as it is; one that is gone is no error.
- **Practice** is a count a device: its numbers only grow, and the larger one stays. The owner's hours are the sum over the
  devices, so two of them never count the same minute twice, and a repeated message adds nothing.

A device's clock may be up to 5 minutes ahead of the server's. A time further ahead counts as none, which is before any
other: one wrong clock must not keep the other devices from changing anything until that time has come.

`ChangeNotes` puts one device's changes into the notes in one transaction, all or nothing. `notes_revision` grows by one
when something really changed. The answer has the number before and after: a device whose copy had the number before has
everything, any other reads the notes again.

What a device says about a piece in the bin is kept with the piece, so that nothing is lost when it comes back.

A shelf that came back from a backup knows less than the devices. The number of a revision cannot tell them so: it goes on
from the backup's, and once another device wrote enough it is one they know, for other notes. So the store has a name
(`Shelf.uid`), and every restore gives it another one. A device keeps the name it saw last. When it sees another, it sends
the passages, lines and minutes it has of every piece before it reads any, and a whole piece where the shelf lost it. The
fields, and whether the piece is in the bin, it sends only where it had heard of a later change (`Piece.update_time`) than
the shelf knows of: a device that was away for a month must not bring last month's title back. Every such change that
arrives moves that time, so a device looks at the name before it sends anything of its own. A turned page does not move it:
the place has a time of its own (`open_time`), and opening a score on one device costs no title of another one.

A piece that is gone from a shelf of the same name was deleted elsewhere more than 30 days ago. A device that still shows
it puts it into its own bin; taken out of there it goes up again. A deletion that waits to be sent, however long, keeps the
piece in the device's bin until the server has heard of it.

## Chores

The object's one Alarm takes a step at a time: a restore first, then the chores, then the backup and its copy. The chores
take a deleted piece away for good after 30 days, and delete its files 35 days later, when no kept backup names them. A
piece made again under the same ID meanwhile keeps its new files. A piece whose files never came whole goes the same way
30 days after its last part or change: only the device that sent them has all of them, and that one makes it again.

A new object does not know whether it lost its data. Until it has looked for a backup in its bucket and, through Storage,
in Dropbox, every call answers `RESTORE_RUNNING`. A Storage that says nothing for an hour does not keep the shelf closed;
one that says it has no Dropbox yet keeps it closed for up to a week, because the devices send what they hold as soon as
the shelf takes it ([backup.md](backup.md#restore)).

## Limits

`worker/src/limits.ts` has them all. The ones an owner may meet: 256 MB a piece, 400 pictures a piece, 1000 pieces with
the deleted ones; and for one piece 200 passages, 5000 lines, 50 devices, and 500,000 points in all its lines, because the
notes are one answer made in the object's memory (a line drawn at 60 points a second for two hours). Lines and passages
can be taken away, a device's count cannot, so it has a refusal of its own (`COUNTS_FULL`). After either refusal the page
sends each kind of note by itself: only what there is no room for stays on that device.

## The page

See [../web/README.md](../web/README.md).

## Signals

| Code | Means |
| --- | --- |
| `access_not_configured` | A login setting is missing or malformed, or the local-only dev bypass is on; the metrics name which, such as `access_owner`: nobody can open the shelf |
| `maintenance_mode` | A restore is unfinished; with `store_not_empty`: an older backup came after the first new rows ([backup.md](backup.md#restore)) |
| `backup_*`, `second_copy_*` | The daily backup or its copy is late, failed or missing |
