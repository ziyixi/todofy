# The page

Vanilla TypeScript with the shared kits (`@ziyixi/ui-kit`, `ui-dom`, `ui-shell`, `ui-charts`), made for an iPad on a
music stand: installed to the home screen, both hands on the keys, no network needed.

## What it shows of a score

Always the owner's own engraving, never a copy set anew: a wrong note in a recognised score costs more than it helps.
What the page does with a score needs only its ink:

1. **Reading** (`src/paper/`, `src/sheet/`, once a piece and device). Each page is drawn in greys, 1600 points wide, set
   upright if it leans, and a web worker finds staves, systems, barlines, the clefs and keys at the head of a system and
   the repeat signs. It works the same for a program's PDF, a scan and a photograph. A page that shows few clefs may lie
   on its side or its head: it is read turned as well, and the way that shows the most of them is kept. A PDF set by a
   program also carries its title, its composer and the numbers at the head of each system as text (`src/numbers.ts`),
   so bars are called what the print calls them; a scan's are counted. A file may hold several pieces or movements that
   each count from 1. Where its numbers begin again, a bar is named with its page, and with which piece on it where a
   page shows more than one (`src/reader/names.ts`), the beat walks to the end of the movement it is in, and only the
   first count can be moved by the owner: the others are the print's. `READING` in `src/intake.ts` is raised when
   reading gets better: every device then reads its pages again. Passages and lines are places on a page and stay; the
   seconds of a bar are kept by its number, so where a new reading finds more bars or fewer, the shading of what was
   practised before stands on other bars. A place counts on the page as it was set upright: where a new reading sets a
   photograph upright otherwise, lines written before stand beside their notes by as much.
2. **Laying out** (`src/layout.ts`). A system fills the width, or is parted at its barlines into two or three larger
   rows with clefs and key again before each, in no more rows than make the notes larger. The screen is an upper and a
   lower half; a turn changes only the half that has been played, so what comes next is always there. A passage is as
   large as its longest row and the screen allow: of all widths the rows can have, the one with the largest notes is
   taken.
3. **Drawing** (`src/reader/strips.ts`). Each system is drawn from the PDF at the device's own resolution, never
   enlarged from a picture; a scan's paper turns white and its ink black (`src/paper/clean.ts`).

**Two pages on one picture** (`src/sheet/spread.ts`). Many scans have a left and a right page of the book side by side.
Such a picture is wider than high, no staff runs through its middle, and there a strip of paper is empty but for its
upper and lower edge, where a photograph shows the table, once the shadow of the fold is taken out. It is cut in that
strip, and each side is read as if it were a page of its own, the left one first; places still count on the whole
picture, so notes in pencil stay where they are. The two may lean differently: the picture is turned by the middle of
both, and each keeps half of the difference. Words between examples or one staff that runs through keep a page whole,
and an upright page is never asked. Exercises that stand in two columns all the way down a page wider than high are read
one column after the other too. A picture of two pages is drawn once more, twice as wide, so that the signs of each page
are as large as on a single one; where the first look parted them, that one does as well, whatever it finds there.

**A photographed page** (`src/sheet/flat.ts`). An open book bends towards its fold, and a phone held aslant makes one
end of a page smaller than the other. Its staves are no straight lines then and its barlines not upright, but that is
what all reading goes by. So such a page is drawn anew as if it lay flat: its stems and barlines say how aslant it was
seen (`upright.ts`), and all that goes on like a staff says together how it bends, at the head and at the foot
(`bow.ts`). It is read like that, and what was found is carried back: places and pencil count on the picture itself, and
the rows that are copied from it keep their bend. A page that is straight is read as it is, to the point. Of two pages
side by side each is laid flat for itself.

A photograph also shows what is not the page. What is dark all over, wider and higher than any sign, is the table or the
shadow in the fold: it is taken out first (`src/sheet/dark.ts`), for staves that end near it would go on into it. Where
the edge of the picture cuts staves off and a strip of empty paper parts them from the rest, they are the other page of
the open book: that strip and all beyond it are left out (`spread.ts`). When all staves of a system seem to end at the
same early place, their lines only bend there, and are followed to where they do end (`staves.ts`).

**A photograph in uneven light** (`src/sheet/even.ts`). Beside the fold of an open book the paper can be as dark as the ink
is elsewhere, and the clefs stand just there. How light the paper is under the ink is measured in squares of four points,
and each point is made lighter by as much as its paper lacks. Such a page is read both as it is and evened, and the
reading that shows a clef on more of its staves counts. Old paper with its stains is not evened. In the dark of a fold
where next to nothing is left of the light, a clef is still not found.

**A photograph out of focus** (`src/sheet/clear.ts`). The lines of a staff are grey there and run into each other. How
much of the way from dark to light one point goes says how blurred a page is; one that is less steep than a good scan is
made clear before its ink is looked for, twice at most. Only the reading sees that picture: the screen shows the
photograph as it is.

**Staves that are not found** (`src/sheet/missed.ts`), worn away or in a size of their own, cannot be read. They are
shown with the system next to them: no music goes from the screen without a word. A system never reaches into the staves
of another one, whatever hangs on it, as the dark edge of a scan does.

**Clefs and keys** (`src/sheet/heads.ts`). A row that begins inside a system, parted or as a passage, needs the clefs
and the key that hold there. So the staff is freed of its lines and compared with small drawn clefs, sharps and flats,
at the head and, for clefs, all along the system. `before.ts` then says what is copied before a row: the system's own
head, or, after a change of clef, that of the nearest staff which begins with the new clef and has the same key. The
keys of a page are read together: a badly printed one is believed where the system above or below has the same. On a
bent row the signs are set to the height at which the row goes on. A clef that was made up would show wrong notes, a
missed one is mostly noticed: clefs take turns, and the next system begins with the one that held last. Where that does
not fit, a clef is not known or the next system of the same movement has another key, the head of the system is drawn
pale: it may not hold any more. A change of key inside a system is not found itself.

**Pages without music.** A piece in which no staff is found at all still turns, half by half. In one that was read, a
page without a staff is left out; the card on the shelf and the panel of the whole piece say which pages those are, but
for the covers before and after the music of a PDF. 看原来的整页 in that panel shows every page as it is in the file
(`src/reader/whole.ts`).

## Parts

| Path | Holds |
| --- | --- |
| `src/app.ts` | Shelf and reader, the address after `#`, new files |
| `src/shelf/` | The shelf: the piece played last, five weeks of practice, the others, the bin |
| `src/reader/` | An open piece: `stage.ts` (the halves), `hands.ts` (taps, swipes, pedals), `beat.ts` (metronome), `order.ts` (which bar comes next), `pen.ts` and `ink.ts` (the pencil), `map.ts`, `whole.ts` (the pages as in the file), `names.ts` (what bars are called), `reader.ts` (the modes and their buttons) |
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
The day on a card is the last one with practice, not the last one on which the piece was opened, and less than half a
minute is no practice, there as in the run of days. A search ends when a
piece opens. Of several files that cannot be taken each is named with its reason.

A press beside a panel only closes the panel, and so does a piece that opens. A name that was typed is kept then; only
Escape takes it back.

The word in the bar says first whether this device can keep anything, then how it stands with the server. It is where to
look before the iPad goes to a piano without a network: it counts the scores whose files are not here yet, a device on
which there is nothing never says that all are on it, and nothing is called synced while a change or a file waits. A
login that has run out offers the way to sign in, also when it is the service itself that says so.

## An open piece

- **Turning.** A tap on the right turns on, on the left edge back, in the middle it calls the buttons; the first turn on
  a device says so once. The press that closes a panel does nothing else.
- **The two halves** (`stage.ts`). A half that is on the screen stays where it is, so a turn changes only the other one;
  opened, or after a jump elsewhere, the piece begins at the top. At the end the half before the last one stays. The
  place that is kept is a bar, not a half: an iPad turned and turned back shows the same bars again. A piece that was
  left at its end begins again on another day, also when only the iPad was locked meanwhile. In
  a file of several movements that is the one that was left at its end.
- **Buttons** lie over the score at its lower edge, those of the pencil and of choosing a passage on the half where the
  hand is not, those of the walk and its count on the half that is not being played.
- **The beat walks through the piece** (`order.ts`, `beat.ts`) with the repeats or without, and shows early where one
  goes back to. It begins at the first bar of the half being played, or at the one a jump or an earlier walk led to.
  Every bar has the same beats, but for a first bar that the print or the owner calls 0: that upbeat is played into the
  count. A pedal or a tap stops the walk, and so do a locked iPad and a sound that another app takes away. One tap goes
  on from that bar; the next turn leaves it.
- **The pencil** writes at once. Its buttons come with the first line, to undo it, and go with a turn, but not in a
  passage, where nothing turns; once the owner put them away with 好了 no line brings them back until 写字 is chosen or a
  piece is opened. The rubber works only while they are there. A line belongs to its system and shows in the row in
  which it lies. One on clefs that are drawn again is kept on those of the print, so it stands on all of them; one
  beside the last bar moves onto it, and one that begins on a page of a two-page picture stays on that page. A line that
  iPadOS breaks off is kept as far as it went. Finger and mouse never write, and 写字 says so until a pencil has touched
  a score on this device: a line may come from another one.
- **A passage** may begin on one page and end on another, and is shown on one screen; where that makes the notes small,
  the page says so. Finger and pencil both choose it. It is kept after a round with the beat or after half a minute, and
  taken away only with a way back.
- **Time** counts for the bars on the screen: up to 4 minutes a half; up to 30 where nothing is left to turn, in a
  passage and in a piece or movement that is on the screen as a whole, for all its bars; and without an end while the
  beat runs in a passage. A turn within 4 minutes says that the time was the half's. Nothing counts before the piece was
  open for half a minute: that was a look at it.

## This device and the others

Everything on the screen comes from this device's copy. A change is made there first and noted as pending by name
(`src/sync/pending.ts`); a round of the sync sends what is pending, once it has seen that the shelf is still the same
one, reads the shelf, then the notes of the pieces whose revision is another, then brings the files that are missing, and
reads the pages once all are here, because that needs no network. Rounds run at the start, four seconds after a change, every five minutes, when the page is looked at again
and when the network comes back. A login that has run out shows in the bar and stops nothing: the page goes on, and one
tap signs in.

A new score stands on the shelf before its pages are read, because reading a book takes minutes and iPadOS may end the
app meanwhile; the next start goes on behind the last page read, also without a network. Only an app that ends in the
middle of a page counts against a score: after three such ends it waits for a tap, or stays as an older release read it
if it opens already. While a piece is open the reading stops after its page, because turning must never wait, and only
files still come. A piece the owner taps goes before all others.

iPadOS also ends the process that holds IndexedDB, and a device may have no room left. The page then goes on with what
is in its memory, opens the storage again, and says so for as long as something is not kept; the server gets it
meanwhile.

A second window would write its older copy over the first one's, so only one runs. The other one says so, goes on by
itself when the first is closed, and can take over.

Where a bar begins, the cover and the number of rows are this device's own and never sent.

## On an iPad

- Pedals that act as a keyboard work (arrows, Page Up and Down, space, Enter). Those that act as a pointer as well send
  a web page nothing (WebKit bug 290779).
- The screen stays on while a piece is open. Safari grants that only on a touch, so it is asked for again at each one.
- Its canvases may have 8192 points a side; a system is drawn on one of its own and never comes near.
- A page may not turn the device, find a file by "Open with" or speak MIDI.

## Development

`npm run dev` here with `wrangler dev` in `../worker` (`DEV_AUTH_BYPASS`). `bazel test //piano/web:check` runs the unit
tests, types, lint and `ui_check` (the built page with an invented score, `ui_check.json`). No real score, title or
practice record belongs in this directory.
