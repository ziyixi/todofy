import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { Search } from "lucide-react";

const OVERLAY = "(display-mode: window-controls-overlay)";

/**
 * Whether the installed app draws its own title bar (Window Controls Overlay, which the owner toggles in
 * Chrome's title bar). The query's `change` event follows the toggle both ways; `geometrychange` stops once
 * the overlay is hidden. While it is on, `html.titlebar-overlay` carries the layout (styles.css) and the theme
 * colour is the page's paper (--pc-surface, by day or at night), so the controls Chrome draws at the right sit on the
 * strip's colour.
 */
export function useTitlebarOverlay(): boolean {
  const [overlay, setOverlay] = useState(
    () => window.matchMedia(OVERLAY).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(OVERLAY);
    const change = () => setOverlay(query.matches);
    change();
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  // Before paint, so the strip never shows over the normal layout.
  useLayoutEffect(() => {
    if (!overlay) return;
    const root = document.documentElement;
    // One theme colour by day and one at night (index.html); both take the paper the page shows now.
    const themes = [
      ...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
    ];
    const colors = themes.map((theme) => theme.content);
    const night = window.matchMedia("(prefers-color-scheme: dark)");
    const paint = () => {
      const paper = getComputedStyle(root)
        .getPropertyValue("--pc-surface")
        .trim();
      if (paper) for (const theme of themes) theme.content = paper;
    };
    root.classList.add("titlebar-overlay");
    paint();
    night.addEventListener("change", paint);
    return () => {
      night.removeEventListener("change", paint);
      root.classList.remove("titlebar-overlay");
      themes.forEach((theme, index) => {
        theme.content = colors[index] ?? theme.content;
      });
    };
  }, [overlay]);
  return overlay;
}

/**
 * The strip over the old title bar: it drags the window, and holds the one search field. The current
 * page's refresh button moves into it by CSS (`.view-refresh`, `.plus-refresh`).
 */
export function TitleBar({
  search,
  searching,
  onSearch,
  searchRef,
}: {
  /** Search's query; the host clears it when another page shows. */
  search: string;
  /** Search is the current page. */
  searching: boolean;
  /** Typing on another page goes to Search. */
  onSearch: (text: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
}) {
  // Opening Search, from the sidebar too, puts the caret here, as the page's own field does.
  useEffect(() => {
    if (searching) searchRef.current?.focus();
  }, [searching, searchRef]);
  return (
    <div className="titlebar">
      <div className="titlebar-area">
        <label className="titlebar-search">
          <Search size={15} />
          <input
            ref={searchRef}
            type="search"
            value={search}
            onChange={(event) => onSearch(event.target.value)}
            placeholder="Search tasks"
            aria-label="Search tasks"
          />
          <kbd>/</kbd>
        </label>
      </div>
    </div>
  );
}
