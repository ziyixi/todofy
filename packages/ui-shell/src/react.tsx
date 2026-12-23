/** suite-bar.ts for the React apps: the same markup, drawn from the same data. */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { ICONS, type IconName } from './icon-paths.ts';
import { plainClick, showCurrent } from './suite-bar.ts';
import { suiteNav, type SuiteLink } from './suite.ts';
import { mountAppSwitcher } from './switcher.ts';

export { go, useHash } from './hash.ts';

/** The app's place in the switcher: its suite's name (or its own), one click to every owner app. */
export function AppSwitcher({ app }: { app: string }) {
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => (slot.current ? mountAppSwitcher(slot.current, { current: app }) : undefined), [app]);
  return <div ref={slot} />;
}

function TabIcon({ name }: { name: IconName }) {
  const slot = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    // eslint-disable-next-line no-restricted-syntax -- ICONS is this package's own constant path markup
    if (slot.current) slot.current.innerHTML = ICONS[name];
  }, [name]);
  return (
    <svg
      ref={slot}
      className="pc-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    />
  );
}

type Go = (path: string) => void;

function BarLink({ link, className, go, mark }: { link: SuiteLink; className: string; go?: Go; mark?: IconName }) {
  return (
    <a
      className={className}
      href={link.href}
      aria-current={link.current ? 'page' : undefined}
      onClick={(event) => {
        if (go === undefined || !link.sameApp || !plainClick(event.nativeEvent)) return;
        event.preventDefault();
        go(link.path);
      }}
    >
      {mark === undefined ? null : <TabIcon name={mark} />}
      {link.label}
    </a>
  );
}

export interface SuiteBarProps {
  /** The app drawing it (an APPS id). */
  app: string;
  /** The page shown: the path, or hashRoute(location) for an app that routes by the hash. */
  route: string;
  /** Opens a page of this app without loading it again; an app that routes by the hash needs none. */
  go?: Go;
  /** The page's status and actions, at the bar's right end. */
  children?: ReactNode;
}

/** The bar of an app in a suite: the switcher, the suite's tabs, `children`, and the current tab's pages under it. */
export function SuiteBar({ app, route, go, children }: SuiteBarProps) {
  const nav = suiteNav(app, route, window.location);
  useEffect(() => {
    document.title = nav.title;
  }, [nav.title]);
  const pages = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pages.current !== null) showCurrent(pages.current);
  }, [nav.title]);
  const follow = go === undefined ? {} : { go };
  return (
    <div className="pc-suite">
      <header className="pc-appbar">
        <div className="pc-appbar-inner">
          <AppSwitcher app={app} />
          <nav className="pc-tabs" aria-label={nav.suite.name}>
            {nav.tabs.map((link) => (
              <BarLink key={link.label} link={link} className="pc-tab" mark={link.icon} {...follow} />
            ))}
          </nav>
          <div className="pc-appbar-end">{children}</div>
        </div>
      </header>
      {nav.pages.length === 0 ? null : (
        <nav className="pc-subtabs" aria-label={`${nav.tab ?? ''}的页面`}>
          <div ref={pages} className="pc-subtabs-inner">
            {nav.pages.map((link) => (
              <BarLink key={link.label} link={link} className="pc-subtab" {...follow} />
            ))}
          </div>
        </nav>
      )}
    </div>
  );
}
