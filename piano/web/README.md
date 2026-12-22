# The page

Vanilla TypeScript with the shared kits (`@ziyixi/ui-kit`, `ui-dom`, `ui-shell`, `ui-charts`), made for an iPad on a
music stand: installed to the home screen, both hands on the keys, no network needed.

## What it shows of a score

Always the owner's own engraving, never a copy set anew: a wrong note in a recognised score costs more than it helps.
What the page does with a score needs only its ink:

1. **Reading** (`src/paper/`, `src/sheet/`, once a piece and device). Each page is drawn in greys, 1600 points wide, set
   upright if it leans, and a web worker finds staves, systems, barlines, the clefs and keys at the head of a system and
   the repeat signs. It works the same for a program's PDF, a scan and a photograph. A PDF set by a program also carries
   its title, its composer and the numbers at the head of each system as text (`src/numbers.ts`), so bars are called what
   the print calls them; a scan's are counted. `READING` in `src/intake.ts` is raised when reading gets better: every
   device then reads its pages again.
2. **Laying out** (`src/layout.ts`). A system fills the width, or is parted at its barlines into two or three larger rows
   with clefs and key again before each, in no more rows than make the notes larger. The screen is an upper and a lower
   half; a turn changes only the half that has been played, so what comes next is always there.
3. **Drawing** (`src/reader/strips.ts`). Each system is drawn from the PDF at the device's own resolution, never enlarged
   from a picture; a scan's paper turns white and its ink black (`src/paper/clean.ts`).

A page in which no staff is found still turns, half by half.

## Parts

| Path | Holds |
| --- | --- |
| `src/app.ts` | Shelf and reader, the address after `#`, new files |
| `src/shelf/` | The shelf: the piece played last, five weeks of practice, the others, the bin |
| `src/reader/` | An open piece: `stage.ts` (the halves), `hands.ts` (taps, swipes, pedals), `beat.ts` (metronome), `order.ts` (which bar comes next), `pen.ts` and `ink.ts` (the pencil), `map.ts`, `reader.ts` (the modes and their buttons) |
| `src/store.ts`, `src/disk.ts` | This device's whole copy, and the IndexedDB it is kept in |
| `src/alone.ts` | One window at a time |
| `src/sync/` | The way to the server and back ([design](../docs/design.md#how-devices-stay-the-same)) |
| `src/anchor.ts` | From a point on a page to a bar and back |
| `src/offline.ts` | Starting without a network (`@ziyixi/offline-shell`) |

## The shelf

The piece played last stands large beside five weeks of practice, the others under them. The blocks along the foot of a
card are the whole piece, darker where it was practised more; in a long piece some neighbouring bars make one block.
The minutes and the run of days count a piece in the bin too: what was practised stays practised.

A score whose pages are still to be read, or whose file is still to come, says so on its card; tapped, it goes first and
opens as soon as it is ready. The shelf is drawn again with every page the sync reads. So a card is made anew only when
what it shows is another, and nothing is drawn while a panel hangs on a card: a button must not go away under a finger.
A press beside a panel only closes the panel, and so does a piece that opens. A name that was typed is kept then; only
Escape takes it back.

The word in the bar says first whether this device can keep anything, then how it stands with the server. A device on
which there is nothing yet never says that all scores are on it, and nothing is called synced while a change waits.

## An open piece

- **Turning.** A tap on the right turns on, on the left edge back, in the middle it calls the buttons; the first turn on a
  device says so once. The press that closes a panel does nothing else.
- **The two halves** (`stage.ts`). A half that is on the screen stays where it is, so a turn changes only the other one;
  opened, or after a jump elsewhere, the piece begins at the top. At the end the half before the last one stays. The
  place that is kept is a bar, not a half: an iPad turned and turned back shows the same bars again.
- **Buttons** lie over the score at its lower edge, those of the pencil and of choosing a passage on the half where the
  hand is not, those of the walk and its count on the half that is not being played.
- **The beat walks through the piece** (`order.ts`, `beat.ts`) with the repeats or without, and shows early where one
  goes back to. It begins at the first bar of the half being played, or at the one a jump or an earlier walk led to.
  Every bar has the same beats, but for a first bar that the print or the owner calls 0: that upbeat is played into the
  count. A pedal or a tap stops the walk, and so do a locked iPad and a sound that another app takes away. One tap goes
  on from that bar; the next turn leaves it.
- **The pencil** writes at once. Its buttons come with the first line, to undo it, and go with a turn; once the owner put
  them away with 好了 no line brings them back until 写字 is chosen or a piece is opened. The rubber works only while
  they are there. A line belongs to its system and shows in the row in which it lies. One on clefs that are drawn again
  is kept on those of the print, so it stands on all of them; one beside the last bar moves onto it. A line that iPadOS
  breaks off is kept as far as it went.
- **A passage** may begin on one page and end on another, and is shown on one screen; where that makes the notes small,
  the page says so. Finger and pencil both choose it. It is kept after a round with the beat or after half a minute, and
  taken away only with a way back.
- **Time** counts for the bars on the screen: up to 4 minutes a half, up to 30 in a passage, where nothing turns, and
  without an end while the beat runs there.

## This device and the others

Everything on the screen comes from this device's copy. A change is made there first and noted as pending by name
(`src/sync/pending.ts`); a round of the sync sends what is pending, reads the shelf, then the notes of the pieces whose
revision is another, then brings the files that are missing and reads them. Rounds run at the start, four seconds after a
change, every five minutes, when the page is looked at again and when the network comes back. A login that has run out
shows in the bar and stops nothing: the page goes on, and one tap signs in.

A new score stands on the shelf before its pages are read, because reading a book takes minutes and iPadOS may end the app
meanwhile; it goes on at the next start. While a piece is open the reading waits at the next page: turning must never
wait. A piece the owner taps goes before all others.

iPadOS also ends the process that holds IndexedDB, and a device may have no room left. The page then goes on with what is
in its memory, opens the storage again, and says so for as long as something is not kept; the server gets it meanwhile.

A second window would write its older copy over the first one's, so only one runs. The other one says so and can take
over.

Where a bar begins, the cover and the number of rows are this device's own and never sent.

## On an iPad

- Pedals that act as a keyboard work (arrows, Page Up and Down, space, Enter). Those that act as a pointer as well send a web
  page nothing (WebKit bug 290779).
- The screen stays on while a piece is open. Safari grants that only on a touch, so it is asked for again at each one.
- Its canvases may have 8192 points a side; a system is drawn on one of its own and never comes near.
- A page may not turn the device, find a file by "Open with" or speak MIDI.

## Development

`npm run dev` here with `wrangler dev` in `../worker` (`DEV_AUTH_BYPASS`). `bazel test //piano/web:check` runs the unit
tests, types, lint and `ui_check` (the built page with an invented score, `ui_check.json`). No real score, title or
practice record belongs in this directory.
