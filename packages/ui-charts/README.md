# UI charts

The charts every owner UI's first screen is made of, and the frame around them: a facts line, a strip of steps, a board
of panels, a detail window. Small [D3](https://d3js.org) modules compute positions; the SVG, the look, the hovering and
the keyboard are here, once. Colours come only from [`@ziyixi/ui-tokens`](../ui-tokens/README.md), cards, buttons and
the dialog from [`@ziyixi/ui-kit`](../ui-kit/README.md). The component site shows each chart (`图表`) and a page put
together from them (`总览页`).

```ts
import '@ziyixi/ui-tokens/tokens.css';
import '@ziyixi/ui-kit/kit.css';
import '@ziyixi/ui-charts/charts.css';
import { columns } from '@ziyixi/ui-charts';
import { Chart, Panel } from '@ziyixi/ui-charts/react'; // or chartBox, panel from '@ziyixi/ui-charts' without React
```

A chart is a value: `columns({ label, at, series, pick })` returns a `Drawing`, and `mountChart` (or `chartBox`, or
React's `<Chart drawing={…}>`) paints it at its host's width, again whenever the width or the drawing changes. Keep the
drawing in `useMemo`: another value repaints. Zoom and focus survive a repaint.

| Drawing     | For                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------- |
| `columns`   | amounts by day or hour, stacked, up or down, with a dashed limit; `figures` writes them, `cut` tames a huge one     |
| `history`   | everything kept, and the part of it that is read: columns over a strip whose window is dragged like a stock chart's |
| `timeline`  | lines including zero over lanes of runs on one time axis, with named groups and zoom           |
| `flow`      | where an amount went, column to column (a Sankey diagram)                                                           |
| `systemMap` | the parts of a system, how each stands now, and what flows between them                                             |
| `matrix`    | one row per thing, one cell per day, by state; rows may stand in named groups (`title` then says both)              |
| `heat`      | weekday by hour, light to dark                                                                                      |
| `ring`      | parts of a total with its number in the middle and a row each                                                       |
| `bars`      | a ranking, or how much of a limit is used and where it will stand                                                   |
| `split`     | one thin line of parts against a limit                                                                              |
| `spark`     | one small line without axes                                                                                         |

## Many records over time

Requests, letters, deliveries, runs: whatever piles up is one page made of the same parts (the component site's
`很多条记录`), never a flat list.

1. `RangeBar` chooses the time: ready stretches (24 小时, 7 天, 30 天, 全部; with `DAY_RANGES`, for counts kept by day,
   今天 in place of 24 小时) and the one picked by hand. The page keeps it as one text in its address (`7d`,
   `2026-12-01_2026-12-07`): `rangeSpan(range, now)` gives the milliseconds, `rangeOf` the text of a stretch,
   `rangeWords` its name.
   React day lists can take `[now, tick]` from `useDayClock()`. It checks the local date when the page is visible
   again and every 15 minutes in the foreground. An explicit refresh can call `tick()` within the same day.
2. `history` shows how many over all the time kept. Dragging an edge of its window, or its middle, chooses the time;
   so does a press on a column. `onWindow` runs once, when the hand lets go. Give it `detail` (the hours of a day) when
   the chosen time has finer parts, and `selected` when the page's detail is about one day of them. A long time puts days
   together in one column; `onGrain` says how many, so a title such as 每天… can follow.
3. `Records` is one dense line for each: when, how it went, its name, what it was about, its kind, a small bar and up to
   four figures under each other, grouped by day. A line opens its `Detail`; one with its own page has an `href`.

The counts per day come from a `:summarize` method beside the list (`proto/README.md`), under the list's own filter:
`dayBins` turns its days into what `history` draws, `binTotals` adds up the chosen time, `hourBins` turns the hours of a
short stretch (`isShort`), counted by the same method, into its `detail`, and `dayGroups` puts a list into the groups of
`Records`. In React, `DayHistory` is the
panel with the first two and `DayRecords` a list of any length, the first rows and more when asked. The list itself takes the same
time as a filter and comes in pages.

One of many things (an app, a source) is chosen in a `Rail` beside its page (`.pc-railed`), not on a wall of tiles.

## Rules

- **Say what is known.** `null` is "nothing recorded": a gap, a short dash or an empty cell, never a zero.
- **A number can be read off.** One huge day must not flatten the others: with `cut`, a column at least ten times the rest
  leaves the scale in a break with its number over it. `figures` writes every column's total where there is room.
- **Hover names, a click opens.** Every mark has a tip; a mark with `pick` opens its detail. A finger taps for the same.
  On both timelines and small lines, a finger follows the values horizontally and can still scroll the page vertically.
  A detail opens in one window (`Detail`, `openDetail`) with its own chart first; picking inside changes that window,
  and the browser's Back closes it. What a window shows, read again, goes in with `update`, which leaves it scrolled
  where it was; a page that draws charts anew by itself calls `holdHeight` on their box first, or it would jump up. For
  a value shown only once, `openDetail`, `show` and `update` take `{ title, buttonsOnly: true }`.
  Only the window's own action can dismiss it. A router that tracks the window itself may pass
  `{ title, buttonsOnly: false, closeRoute }` to `openDetail`. The callback receives dismissal and the kit skips
  its automatic history entry. The close button, Escape and scrim still work. `DetailRows` are the rows under that chart.
- **One tab stop per chart.** The arrow keys walk its marks by row and column, Enter opens, Escape hides the tip. A
  line reads point by point as a slider. Modified arrows stay with the browser. After a repaint, the focused mark,
  or the mark a window opened from, keeps its place without scrolling the page.
- **A cursor follows the hand.** `columns({ cursor })` draws a line that a pointer, a finger or the arrow keys drag from
  column to column. `onMove` runs for every column on the way, so the page can change while it is dragged.
- **Colour.** A series takes the slots of `SERIES_ORDER` (seven, checked for colour-blind readers); an
  eighth part goes into 其他. Status colours (`ok`, `warn`, `danger`) never stand for a series, and a state also differs
  in shape and in words.
- **Narrow pages.** Columns, grids, lines and flows fit a phone. When a column of a flow has too little room, the
  full name and number stay in its tip. The final column remains visible. `systemMap` scrolls sideways under 720 px.
  Without room at their right ends, the names of several lines stand over the chart (`lines.named` when the page has its
  own legend); a grid's long group names get a line of their own above their rows.
- **Nothing to draw.** A `flow` without a positive link draws the kit's empty state. A page that knows why there is none
  says so in the chart's place.
- **Motion says something.** Only `systemMap` moves by itself: dots all travel at one speed, closer together where more
  went along, and none on a line nothing counts, to a broken stop, or for a reader who asked for less motion. `flow` with
  `moving` glides to newly chosen amounts and lets small grains run for a few seconds, or along the lit path; it stands
  still for that reader too.
- Labels are measured by a rule of thumb (`textWidth`), so a chart needs no canvas and paints the same in a test. Without
  a layout engine it is 720 px wide.

`lightweight-charts` stays for candlesticks; a chart only one app needs is drawn in that app with `draw` and
`Frame.marks`, so it answers the pointer and the keyboard like the rest.

`bazel test //packages/ui-charts:check` runs the type check, lint and tests.
