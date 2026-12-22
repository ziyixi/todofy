/** What the page 请求追踪 counts by: hour, service, name and duration, each beside the filter's other conditions. */
import { BANDS_MS, dayStart, HOUR_MS, inside, matches, type Cell, type RequestFilter, type Store } from './store.ts';

export interface Tally {
  requests: number;
  failed: number;
  longest: number;
}

export interface Counts {
  /** The first of the hours, counted from 1970. */
  readonly first: number;
  /** Every hour from the first to the present one, whatever time the filter names. */
  readonly hours: readonly Tally[];
  readonly services: readonly { readonly service: string; readonly tally: Tally }[];
  /** Those of the filter's service; none without one. */
  readonly names: readonly { readonly name: string; readonly step: boolean; readonly tally: Tally }[];
  /** One for each duration band. */
  readonly bands: readonly Tally[];
}

const nothing = (): Tally => ({ requests: 0, failed: 0, longest: 0 });

/** Adds a cell to a tally: the failed ones alone when the filter means those. */
function add(tally: Tally, { requests, failed, longest }: Cell, failedOnly: boolean): void {
  tally.requests += failedOnly ? failed : requests;
  tally.failed += failed;
  tally.longest = Math.max(tally.longest, longest);
}

class Tallies<Key> {
  private readonly tallies = new Map<Key, Tally>();

  of(key: Key): Tally {
    const tally = this.tallies.get(key) ?? nothing();
    this.tallies.set(key, tally);
    return tally;
  }

  entries(): [Key, Tally][] {
    return [...this.tallies].sort(([, a], [, b]) => b.requests - a.requests);
  }

  keys(): Key[] {
    return [...this.tallies.keys()];
  }
}

export function countAll(store: Store, filter: RequestFilter, now: number): Counts {
  const [hours, services, names, bands] = [
    new Tallies<number>(),
    new Tallies<string>(),
    new Tallies<string>(),
    new Tallies<number>(),
  ];
  const { failedOnly } = filter;
  const anyService = { ...filter, service: '', name: '' };
  const [anyName, anyBand] = [
    { ...filter, name: '' },
    { ...filter, band: null },
  ];
  for (const cell of store.cells()) {
    if (matches(filter, cell)) add(hours.of(cell.hour), cell, failedOnly);
    if (!inside(filter, cell.hour)) continue;
    if (matches(anyService, cell)) add(services.of(cell.service), cell, failedOnly);
    if (filter.service !== '' && matches(anyName, cell))
      add(names.of(`${cell.step ? 'step' : 'run'} ${cell.name}`), cell, failedOnly);
    if (matches(anyBand, cell)) add(bands.of(cell.band), cell, failedOnly);
  }
  const oldest = store.oldestDay();
  const present = Math.floor(now / HOUR_MS);
  const first = Math.min(present, ...hours.keys(), ...(oldest === undefined ? [] : [dayStart(oldest) / HOUR_MS]));
  return {
    first,
    hours: Array.from({ length: present - first + 1 }, (_, index) => hours.of(first + index)),
    services: services.entries().map(([service, tally]) => ({ service, tally })),
    names: names.entries().map(([key, tally]) => {
      const [kind, name = ''] = key.split(' ');
      return { name, step: kind === 'step', tally };
    }),
    bands: Array.from({ length: BANDS_MS.length + 1 }, (_, band) => bands.of(band)),
  };
}
