/** CSS selectors for a block: a quick path for each block of a list, and a short lasting one for the block that is kept. */
import { finder } from '@medv/finder';
import { childrenOf, idOf, parentOf } from './element.ts';
import { isGenerated } from './text.ts';

const NAMING = /^(?:data-testid|name|role|itemprop|aria-label)$/;
const ATTRIBUTE_MAX = 60;
const SEARCH_MS = 300;

/** The path from the nearest lasting id (or the body) down, by position among siblings of the same tag. */
export function pathOf(e: Element): string {
  const steps: string[] = [];
  for (let at: Element | null = e; at !== null && at !== document.body; at = parentOf(at)) {
    const id = idOf(at);
    if (at !== e && id !== '' && !isGenerated(id)) return [`#${CSS.escape(id)}`, ...steps].join(' > ');
    const { localName } = at;
    const around = parentOf(at);
    const same = [...(around === null ? [] : childrenOf(around))].filter((other) => other.localName === localName);
    steps.unshift(`${CSS.escape(localName)}:nth-of-type(${String(same.indexOf(at) + 1)})`);
  }
  return ['body', ...steps].join(' > ');
}

/** The shortest selector made of names that last; it takes up to 0.3 s to find. */
export function lastingSelector(e: Element): string {
  try {
    return finder(e, {
      attr: (name, value) => NAMING.test(name) && value.length < ATTRIBUTE_MAX,
      idName: (name) => !isGenerated(name),
      className: (name) => !isGenerated(name),
      timeoutMs: SEARCH_MS,
    });
  } catch {
    return pathOf(e);
  }
}
