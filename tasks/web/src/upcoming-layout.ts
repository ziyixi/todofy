/**
 * How Upcoming lays out its week: a dated list, or a board with one column per day. The owner's choice is kept in
 * this browser; without one, a wide window starts on the board and a narrow one on the list.
 */
export type UpcomingLayout = "list" | "board";

const KEY = "tasks.upcoming-layout";
/** Below this width seven day columns no longer fit beside the sidebar. */
const BOARD_WIDTH = "(min-width: 1200px)";

export function upcomingLayout(): UpcomingLayout {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored === "list" || stored === "board") return stored;
  } catch {
    // A blocked storage falls back to the window's width.
  }
  return typeof matchMedia === "function" && matchMedia(BOARD_WIDTH).matches
    ? "board"
    : "list";
}

export function rememberUpcomingLayout(layout: UpcomingLayout): void {
  try {
    localStorage.setItem(KEY, layout);
  } catch {
    // Remembering is a convenience; the layout still switches.
  }
}
