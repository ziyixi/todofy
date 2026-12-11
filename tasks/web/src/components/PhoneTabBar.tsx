import { CalendarDays, CalendarRange, Inbox, Menu, Plus, Timer } from 'lucide-react';
import type { Route } from '../routes';

// feature: phone.tab-bar
const TABS = [
  { page: 'inbox', title: 'Inbox', icon: Inbox },
  { page: 'today', title: 'Today', icon: CalendarDays },
  { page: 'upcoming', title: 'Upcoming', icon: CalendarRange },
  { page: 'focus', title: 'Focus', icon: Timer },
] as const;

/**
 * The phone's navigation (phone.css shows it at phone widths only): the four daily pages as tabs, More for the rest
 * of the sidebar as a sheet, and the add button floating above the bar. Every page stays reachable through More.
 */
export function PhoneTabBar({
  route,
  moreOpen,
  onMore,
  onAdd,
  showAdd,
}: {
  route: Route;
  moreOpen: boolean;
  onMore: () => void;
  onAdd: () => void;
  /** Pages that add tasks show the add button; Plan, Mail, Goals and GTD have their own actions. */
  showAdd: boolean;
}) {
  const inTabs = TABS.some((tab) => tab.page === route.page);
  return (
    <>
      {showAdd && (
        <button type="button" className="phone-add" aria-label="Add task" onClick={onAdd}>
          <Plus size={26} strokeWidth={2.4} />
        </button>
      )}
      <nav className="phone-tabs" aria-label="Pages">
        {TABS.map(({ page, title, icon: Icon }) => {
          const current = route.page === page && !moreOpen;
          return (
            <a
              key={page}
              href={`#/${page}`}
              className="phone-tab"
              aria-current={current ? 'page' : undefined}
              onClick={(event) => {
                // The current page's tab scrolls back to the top, as a native tab bar does.
                if (window.location.hash === `#/${page}`) {
                  event.preventDefault();
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }
              }}
            >
              <Icon size={22} strokeWidth={current ? 2.3 : 1.8} />
              <span>{title}</span>
            </a>
          );
        })}
        <button
          type="button"
          className="phone-tab"
          aria-expanded={moreOpen}
          aria-current={!inTabs && !moreOpen ? 'page' : undefined}
          onClick={onMore}
        >
          <Menu size={22} strokeWidth={moreOpen || !inTabs ? 2.3 : 1.8} />
          <span>More</span>
        </button>
      </nav>
    </>
  );
}
