import {
  ChartColumn,
  DatabaseBackup,
  Ellipsis,
  House,
  Inbox,
  LayoutGrid,
  Rocket,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { routeHash, type TabId } from '../router';

export interface Tab {
  readonly view: TabId;
  readonly label: string;
  readonly icon: LucideIcon;
  /** On a phone: in the bottom bar, or under 更多. */
  readonly phone: 'bar' | 'more';
}

/**
 * The seven tabs (DESIGN 4.10; docs/design.md "Home's pages"): a row under the title from 720 px; on a phone a bottom
 * bar of 首页、事项、应用 and 更多, which opens 发布、用量、备份、流程.
 */
export const TABS: readonly Tab[] = [
  { view: 'home', label: '首页', icon: House, phone: 'bar' },
  { view: 'items', label: '事项', icon: Inbox, phone: 'bar' },
  { view: 'apps', label: '应用', icon: LayoutGrid, phone: 'bar' },
  { view: 'releases', label: '发布', icon: Rocket, phone: 'more' },
  { view: 'usage', label: '用量', icon: ChartColumn, phone: 'more' },
  { view: 'backups', label: '备份', icon: DatabaseBackup, phone: 'more' },
  { view: 'flows', label: '流程', icon: Workflow, phone: 'more' },
];

/** The tabs under 更多 on a phone. */
export const MORE_TABS: readonly Tab[] = TABS.filter((tab) => tab.phone === 'more');

export function tabLabel(view: TabId): string {
  return TABS.find((tab) => tab.view === view)?.label ?? '';
}

function Badge({ count }: { count: number }) {
  return count > 0 ? (
    <span className="tab-badge" aria-hidden="true">
      {count}
    </span>
  ) : null;
}

const badgeText = (count: number) => (count > 0 ? `，${String(count)} 项需关注` : '');

/**
 * What 更多's slot in the phone's bar shows: 更多 with the four's counts summed; on one of the four that tab itself
 * (its icon, its name and only its own count), so the slot never carries another tab's count under its name.
 */
export function moreSlot(current: TabId, badges: Readonly<Record<TabId, number>>): { tab: Tab | null; count: number } {
  const tab = MORE_TABS.find((candidate) => candidate.view === current) ?? null;
  return {
    tab,
    count: tab !== null ? badges[tab.view] : MORE_TABS.reduce((sum, candidate) => sum + badges[candidate.view], 0),
  };
}

/**
 * The views' tabs. Every tab is a link in one row; on a phone CSS keeps the bar's three and shows 更多 instead of the
 * other four, whose menu lists them (a disclosure: Escape or a choice closes it and focus returns to 更多). Opened from
 * the keyboard, focus moves into the menu; opened by a tap or a click, it stays on 更多 (no ring on a choice not made).
 */
export function TabBar({ current, badges }: { current: TabId; badges: Readonly<Record<TabId, number>> }) {
  // The menu is open for the tab it was opened on, so a choice (or any route change) closes it.
  const [openOn, setOpenOn] = useState<TabId | null>(null);
  const open = openOn === current;
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const byKeyboard = useRef(false);
  const slot = moreSlot(current, badges);
  const SlotIcon = slot.tab?.icon ?? Ellipsis;

  useEffect(() => {
    if (!open) return;
    if (byKeyboard.current) menu.current?.querySelector<HTMLElement>('a')?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpenOn(null);
      button.current?.focus();
    }
    function onPointer(event: PointerEvent) {
      const target = event.target as Node;
      if (!menu.current?.contains(target) && !button.current?.contains(target)) setOpenOn(null);
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointer);
    };
  }, [open]);

  return (
    <nav className="tabs" aria-label="视图">
      {TABS.map((tab) => {
        const Icon = tab.icon;
        const badge = badges[tab.view];
        return (
          <a
            key={tab.view}
            className={`tab${tab.phone === 'more' ? ' tab-secondary' : ''}`}
            href={routeHash({ view: tab.view })}
            aria-current={current === tab.view ? 'page' : undefined}
          >
            <span className="tab-icon-wrap">
              <Icon size={20} aria-hidden="true" className="tab-icon" />
              <Badge count={badge} />
            </span>
            <span aria-hidden="true">{tab.label}</span>
            <span className="visually-hidden">
              {tab.label}
              {badgeText(badge)}
            </span>
          </a>
        );
      })}
      <button
        ref={button}
        type="button"
        className={`tab tab-more${slot.tab ? ' tab-current' : ''}`}
        aria-expanded={open}
        aria-controls="tab-menu"
        onClick={(event) => {
          // A click from Enter or Space has no pointer behind it (detail 0).
          byKeyboard.current = event.detail === 0;
          setOpenOn((value) => (value === current ? null : current));
        }}
      >
        <span className="tab-icon-wrap">
          <SlotIcon size={20} aria-hidden="true" className="tab-icon" />
          <Badge count={slot.count} />
        </span>
        <span aria-hidden="true">{slot.tab ? slot.tab.label : '更多'}</span>
        <span className="visually-hidden">
          更多：{MORE_TABS.map((tab) => tab.label).join('、')}
          {slot.tab ? `（当前：${slot.tab.label}）` : ''}
          {badgeText(slot.count)}
        </span>
      </button>
      {open ? (
        <div ref={menu} id="tab-menu" className="tab-menu">
          {MORE_TABS.map((tab) => {
            const Icon = tab.icon;
            return (
              <a
                key={tab.view}
                href={routeHash({ view: tab.view })}
                aria-current={current === tab.view ? 'page' : undefined}
                onClick={() => setOpenOn(null)}
              >
                <Icon size={18} aria-hidden="true" />
                {tab.label}
                <Badge count={badges[tab.view]} />
                <span className="visually-hidden">{badgeText(badges[tab.view])}</span>
              </a>
            );
          })}
        </div>
      ) : null}
    </nav>
  );
}
