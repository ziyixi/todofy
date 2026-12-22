import { Select } from '@ziyixi/ui-kit';
import { useEffect, useRef } from 'react';
import { StateMark } from './StateMark.tsx';
import { STATE_WORDS, type State } from './words.ts';

export interface RailItem {
  readonly id: string;
  readonly name: string;
  readonly href: string;
  readonly state?: State;
  /** One quiet figure at the right end (3 件, 2 小时前). */
  readonly text?: string;
}

export interface RailGroup {
  readonly name: string;
  readonly items: readonly RailItem[];
}

export interface RailProps {
  /** What is chosen here (应用). */
  readonly label: string;
  readonly groups: readonly RailGroup[];
  /** The item the page beside it shows; none on the page about all of them. */
  readonly current?: string;
  /** The page about all of them, first. */
  readonly all?: { readonly name: string; readonly href: string };
}

const ALL = '';

/**
 * One of many, beside the page about it: a narrow list by group with how each one stands, instead of a wall of tiles.
 * Stand it first in a `.pc-railed` box, the page second. On a narrow page it is one field over the page.
 */
export function Rail({ label, groups, current = ALL, all }: RailProps) {
  const items = groups.flatMap((group) => group.items);
  const list = useRef<HTMLElement>(null);
  // A page opened by a link from elsewhere: a long list shows where it stands.
  useEffect(() => {
    const nav = list.current;
    const item = nav?.querySelector<HTMLElement>('[aria-current]');
    if (!nav || !item) return;
    const [top, bottom] = [item.offsetTop, item.offsetTop + item.offsetHeight];
    if (top < nav.scrollTop || bottom > nav.scrollTop + nav.clientHeight)
      nav.scrollTop = (top + bottom - nav.clientHeight) / 2;
  }, [current]);
  const options = [
    ...(all === undefined ? [] : [{ value: ALL, label: all.name }]),
    ...items.map(({ id, name, state, text }) => ({
      value: id,
      label: name,
      ...(state === undefined || state === 'ok' ? { detail: text } : { detail: STATE_WORDS[state] }),
    })),
  ];
  const go = (id: string) => {
    const href = id === ALL ? all?.href : items.find((item) => item.id === id)?.href;
    if (href !== undefined) window.location.assign(href);
  };
  return (
    <>
      <div className="pc-rail-field">
        <Select label={label} value={current} options={options} onChange={go} />
      </div>
      <nav ref={list} className="pc-rail" aria-label={label}>
        {all !== undefined && (
          <a className="pc-rail-item" href={all.href} aria-current={current === ALL ? 'page' : undefined}>
            {all.name}
          </a>
        )}
        {groups.map((group) => (
          <section key={group.name}>
            <h3>{group.name}</h3>
            <ul>
              {group.items.map((item) => (
                <li key={item.id}>
                  <a className="pc-rail-item" href={item.href} aria-current={item.id === current ? 'page' : undefined}>
                    {item.state !== undefined && <StateMark state={item.state} />}
                    <span>{item.name}</span>
                    {item.text !== undefined && <small>{item.text}</small>}
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </nav>
    </>
  );
}
