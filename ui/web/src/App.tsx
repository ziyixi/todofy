import { EmptyState, IconButton, MenuButton, TextField, withViewTransition } from '@ziyixi/ui-kit';
import { appName, mountAppSwitcher } from '@ziyixi/ui-shell';
import { Menu as MenuIcon, Search, SunMoon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ComponentPage } from './pages/ComponentPage.tsx';
import { Foundation } from './pages/Foundation.tsx';
import { Overview } from './pages/Overview.tsx';
import { COMPONENTS, GROUPS, type ComponentEntry } from './registry.ts';
import { FOUNDATIONS, parseRoute, routeTitle, type Route } from './routes.ts';
import { TOKENS, switchStyles } from './tokens.ts';

const SWITCH_STYLES = switchStyles(TOKENS);

export const SCHEMES = [
  { value: 'auto', label: '跟随系统' },
  { value: 'day', label: '白天' },
  { value: 'night', label: '夜间' },
] as const;

export const POINTERS = [
  { value: 'auto', label: '按设备' },
  { value: 'mouse', label: '鼠标' },
  { value: 'touch', label: '触屏' },
] as const;

type Scheme = (typeof SCHEMES)[number]['value'];
type Pointer = (typeof POINTERS)[number]['value'];

function stored<T extends string>(key: string, allowed: readonly { value: T }[]): T {
  const fallback = allowed[0]?.value as T;
  try {
    const value = localStorage.getItem(key);
    return allowed.find((option) => option.value === value)?.value ?? fallback;
  } catch {
    return fallback;
  }
}

function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // A private window without storage keeps the choice for this visit only.
  }
}

/** The page's scheme and control sizes, on <html> so the whole site (and every pop-up) follows. */
function applyDisplay(scheme: Scheme, pointer: Pointer): void {
  const root = document.documentElement;
  root.dataset.colorScheme = scheme === 'auto' ? 'auto' : 'light';
  if (scheme === 'auto') delete root.dataset.scheme;
  else root.dataset.scheme = scheme;
  if (pointer === 'auto') delete root.dataset.pointer;
  else root.dataset.pointer = pointer;
}

/** The app's name in its bar: the shared app switcher, which opens every owner app. */
function Brand() {
  const slot = useRef<HTMLDivElement>(null);
  useEffect(() => (slot.current ? mountAppSwitcher(slot.current, { current: 'ui' }) : undefined), []);
  return <div ref={slot} />;
}

function matches(entry: ComponentEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  return [entry.name, entry.id, ...entry.react, ...entry.css, ...entry.mac].some((text) =>
    text.toLowerCase().includes(needle),
  );
}

function NavLink({ href, current, children }: { href: string; current: boolean; children: string }) {
  return (
    <a className="nav-link" href={href} aria-current={current ? 'page' : undefined}>
      {children}
    </a>
  );
}

function Sidebar({ route, query, onQuery }: { route: Route; query: string; onQuery: (query: string) => void }) {
  const foundations = FOUNDATIONS.filter((item) => query.trim() === '' || item.name.includes(query.trim()));
  const components = COMPONENTS.filter((entry) => matches(entry, query));
  const currentId = route.page === 'component' ? route.entry.id : route.page === 'foundation' ? route.id : '';
  return (
    <>
      <div className="nav-search">
        <TextField aria-label="搜索组件" placeholder="搜索组件" icon={<Search />} value={query} onChange={onQuery} />
      </div>
      <NavLink href="#/" current={route.page === 'overview'}>
        概览
      </NavLink>
      {foundations.length > 0 ? <h2 className="nav-group">基础</h2> : null}
      {foundations.map((item) => (
        <NavLink key={item.id} href={`#/foundations/${item.id}`} current={currentId === item.id}>
          {item.name}
        </NavLink>
      ))}
      {GROUPS.map((group) => {
        const entries = components.filter((entry) => entry.group === group);
        if (entries.length === 0) return null;
        return (
          <div key={group}>
            <h2 className="nav-group">{group}</h2>
            {entries.map((entry) => (
              <NavLink key={entry.id} href={`#/components/${entry.id}`} current={currentId === entry.id}>
                {entry.name}
              </NavLink>
            ))}
          </div>
        );
      })}
      {foundations.length === 0 && components.length === 0 ? <p className="nav-none">没有匹配的页面</p> : null}
    </>
  );
}

function Page({ route }: { route: Route }) {
  if (route.page === 'overview') return <Overview />;
  if (route.page === 'foundation') return <Foundation id={route.id} name={route.name} />;
  if (route.page === 'component') return <ComponentPage key={route.entry.id} entry={route.entry} />;
  return (
    <EmptyState title="找不到这一页" hint="地址可能写错了，或者这个组件改了名字。">
      <a className="pc-link" href="#/">
        回到概览
      </a>
    </EmptyState>
  );
}

interface BarProps {
  navOpen: boolean;
  onNav: () => void;
  scheme: Scheme;
  onScheme: (scheme: Scheme) => void;
  pointer: Pointer;
  onPointer: (pointer: Pointer) => void;
}

/** The shared app bar: the switcher, the narrow screens' table of contents, and the display settings. */
function Bar({ navOpen, onNav, scheme, onScheme, pointer, onPointer }: BarProps) {
  return (
    <header className="pc-appbar">
      <div className="pc-appbar-inner">
        <Brand />
        <div className="pc-appbar-end">
          <span className="nav-toggle">
            <IconButton
              label="目录"
              icon={<MenuIcon />}
              aria-expanded={navOpen}
              aria-controls="site-nav"
              onClick={onNav}
            />
          </span>
          <MenuButton
            label="显示设置"
            icon={<SunMoon />}
            align="end"
            items={[
              { caption: '配色' },
              ...SCHEMES.map((option) => ({
                label: option.label,
                checked: scheme === option.value,
                onSelect: () => onScheme(option.value),
              })),
              { separator: true },
              { caption: '控件尺寸' },
              ...POINTERS.map((option) => ({
                label: option.label,
                checked: pointer === option.value,
                onSelect: () => onPointer(option.value),
              })),
            ]}
          />
        </div>
      </div>
    </header>
  );
}

/** The library site: the shared bar, a sidebar of every page, and the page the address names. */
export function App() {
  const [route, setRoute] = useState(() => parseRoute(window.location.hash));
  const [query, setQuery] = useState('');
  const [navOpen, setNavOpen] = useState(false);
  const [scheme, setScheme] = useState<Scheme>(() => stored('ui.scheme', SCHEMES));
  const [pointer, setPointer] = useState<Pointer>(() => stored('ui.pointer', POINTERS));
  const main = useRef<HTMLElement>(null);

  useEffect(() => {
    const update = () => {
      withViewTransition(() => {
        setRoute(parseRoute(window.location.hash));
        setNavOpen(false);
      }, flushSync);
      window.scrollTo({ top: 0 });
      main.current?.focus({ preventScroll: true });
    };
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  useEffect(() => {
    document.title = `${routeTitle(route)} · ${appName('ui')}`;
  }, [route]);
  useEffect(() => applyDisplay(scheme, pointer), [scheme, pointer]);

  const chooseScheme = (value: Scheme) => {
    setScheme(value);
    remember('ui.scheme', value);
  };
  const choosePointer = (value: Pointer) => {
    setPointer(value);
    remember('ui.pointer', value);
  };

  return (
    <div className="site">
      <style>{SWITCH_STYLES}</style>
      <a
        href="#main"
        className="skip-link"
        onClick={(event) => {
          event.preventDefault();
          main.current?.focus();
        }}
      >
        跳到主要内容
      </a>
      <Bar
        navOpen={navOpen}
        onNav={() => setNavOpen((current) => !current)}
        scheme={scheme}
        onScheme={chooseScheme}
        pointer={pointer}
        onPointer={choosePointer}
      />
      <div className="site-body">
        <nav className="site-nav" id="site-nav" aria-label="目录" data-open={navOpen ? '' : undefined}>
          <Sidebar route={route} query={query} onQuery={setQuery} />
        </nav>
        <main id="main" className="site-main" tabIndex={-1} ref={main}>
          <Page route={route} />
        </main>
      </div>
    </div>
  );
}
