import { describe, expect, it } from 'vitest';
import fixture from './fixtures/private-catalog.json';
import inventory from '../src/account-inventory.json';
import { registryView } from '../src/registry-view.ts';
import { REGISTRY, outboundPerTick, outboundPerRefresh } from '../src/registry.ts';
import { DESIRED, compareDrift } from '../src/drift.ts';
import {
  homeCatalog,
  joinPrivateCatalog,
  parsePrivateCatalog,
  PRIVATE_CAPABILITY_REPORTS_MAX,
  PRIVATE_CATALOG_CHUNK_BYTES,
  PRIVATE_CATALOG_CHUNK_NAMES,
  PRIVATE_CATALOG_ENTRIES_MAX,
  PRIVATE_CATALOG_ERROR,
  PRIVATE_CATALOG_MAX_BYTES,
  PRIVATE_CATALOG_TOO_LARGE,
  PRIVATE_CATALOG_UNUSED,
  splitPrivateCatalog,
} from '../src/private-catalog.ts';
import { resourceRows, workerRows, mergeScripts } from '../src/discovery.ts';
import { CAPABILITY_REPORTS } from '../src/capability-report.ts';
import { CATALOG_NEAR_LIMIT_CODE, catalogSizeConditions } from '../src/catalog-size.ts';
import { DECLARED_JOBS } from '../src/registry-jobs.ts';
import { PUBLIC_MAP } from '../src/system-map.ts';

const raw = JSON.stringify(fixture);

function first<T>(items: readonly T[]): T {
  const item = items[0];
  if (item === undefined) throw new Error('empty synthetic fixture');
  return item;
}

describe('optional private registration', () => {
  it('preserves public defaults and joins private IDs consistently across owner views and drift', () => {
    expect(homeCatalog()).toEqual({
      registry: REGISTRY,
      desired: DESIRED,
      capabilities: CAPABILITY_REPORTS,
      shellApps: [],
      callerNames: {},
      fixRoots: {},
      privateBytes: 0,
      map: PUBLIC_MAP,
      jobs: DECLARED_JOBS,
      releaseUnits: [],
      privateWorkflows: [],
    });
    expect(homeCatalog('')).toEqual(homeCatalog());
    const catalog = homeCatalog(raw);
    expect(catalog.registry.entries).toHaveLength(REGISTRY.entries.length + 2);
    expect(catalog.desired.workers).toMatchObject(DESIRED.workers);
    expect(outboundPerTick(catalog.registry)).toBe(outboundPerTick() + 1);
    expect(outboundPerRefresh(catalog.registry)).toBe(outboundPerRefresh() + 1);
    const view = registryView('test', catalog.registry);
    expect(view.entries.find((entry) => entry.id === 'demo-one')).toMatchObject({
      name: '演示one',
      scripts: ['demo-edge-one'],
    });
    expect(JSON.stringify(view)).not.toContain('/healthz');
    expect(JSON.stringify(view)).not.toContain('private/demo');
    const now = Date.parse('2026-10-01T14:00:00Z');
    const scripts = mergeScripts(
      null,
      ['demo-edge-one', 'unknown-extra'].map((script) => ({
        script,
        requests: 10,
        errors: 0,
        subrequests: 0,
        cpu_p50_us: null,
        cpu_p99_us: null,
        do_requests: 0,
        do_errors: 0,
      })),
      false,
      now,
    );
    expect(workerRows(scripts, now, catalog.registry).find((worker) => worker.script === 'demo-edge-one')?.entry).toBe(
      'demo-one',
    );
    expect(
      workerRows(scripts, now, catalog.registry).find((worker) => worker.script === 'unknown-extra')?.entry,
    ).toBeNull();
    expect(
      resourceRows(
        {
          d1: [],
          do: [],
          r2: [
            { id: 'demo-store-one', size_bytes: 1, class_a: 0, class_b: 0 },
            { id: 'unknown-extra', size_bytes: 1, class_a: 0, class_b: 0 },
          ],
        },
        scripts,
        now,
        catalog.registry,
      ),
    ).toMatchObject([
      { id: 'demo-store-one', resource: 'demo-store-one', entry: 'demo-one' },
      { id: 'unknown-extra', resource: null, entry: null },
    ]);
    const findings = compareDrift(
      catalog.desired,
      {
        scripts: [...inventory.workers, 'demo-edge-one', 'demo-edge-two', 'unknown-extra'],
        domains: [],
        routes: [],
        changes: [],
        zones_unchecked: 0,
        truncated: false,
      },
      {},
    );
    expect(findings.filter((finding) => finding.category === 'scripts')).toEqual([
      { category: 'scripts', script: 'unknown-extra', name: 'unknown-extra', kind: 'extra' },
    ]);
  });

  it('rejects malformed attachments, public identity collisions, unsupported sources and probes outside the owner zone', () => {
    const bad = (edit: (value: typeof fixture) => void): string => {
      const value = structuredClone(fixture);
      edit(value);
      return JSON.stringify(value);
    };
    for (const input of [
      ' ',
      '{}',
      bad((value) => {
        first(value.registry.entries).id = 'home';
      }),
      bad((value) => {
        first(value.registry.workers).script = 'home';
      }),
      bad((value) => {
        first(value.registry.resources).id = 'infra-state';
      }),
      bad((value) => {
        first(value.registry.resources).match = 'infra-state';
      }),
      bad((value) => {
        first(value.registry.entries).status.type = 'ops_v1';
      }),
      bad((value) => {
        first(value.registry.entries).status.url = 'https://other.example/healthz';
      }),
      bad((value) => {
        value.desired.workers['demo-edge-one'].custom_domains = ['home.ziyixi.science'];
      }),
      bad((value) => {
        value.desired.zones = ['other.example'];
      }),
      bad((value) => {
        value.desired.workers['demo-edge-one'].bindings.push({ name: 'STORE', type: 'r2_bucket', source: 'config' });
      }),
      bad((value) => {
        Object.assign(first(value.registry.entries).status, { body: 'other' });
      }),
      // An OpsStatus body is JSON and 200 only.
      bad((value) => {
        Object.assign(first(value.registry.entries).status, { body: 'ops_v1' });
      }),
    ])
      expect(() => parsePrivateCatalog(input)).toThrow(PRIVATE_CATALOG_ERROR);
    // A probe whose answer is the app's OpsStatus: its signals then count as an ops_v1 app's.
    const ops = bad((value) => {
      Object.assign(first(value.registry.entries).status, { body: 'ops_v1', content_type: 'application/json' });
    });
    expect(homeCatalog(ops).registry.entries.find((entry) => entry.id === 'demo-one')?.status).toMatchObject({
      type: 'public_http',
      body: 'ops_v1',
    });
  });

  it('takes a full catalogue, one probe an entry, within the budgets of a tick and a refresh, and none beyond', () => {
    const sized = (count: number): string => {
      const value = structuredClone(fixture);
      const probed = first(value.registry.entries);
      for (let index = value.registry.entries.length; index < count; index++) {
        // Its Worker is demo-one's own, so the others report no error rate.
        const text = JSON.stringify({ ...probed, order: probed.order + index }).replace(',"error_rate":true', '');
        value.registry.entries.push(JSON.parse(text.replaceAll('demo-one', `demo-n${String(index)}`)) as typeof probed);
      }
      return JSON.stringify(value);
    };
    const { registry } = homeCatalog(sized(PRIVATE_CATALOG_ENTRIES_MAX));
    expect(registry.entries).toHaveLength(REGISTRY.entries.length + PRIVATE_CATALOG_ENTRIES_MAX);
    // The fixture's second entry is a link without a probe.
    expect(outboundPerTick(registry)).toBe(outboundPerTick() + PRIVATE_CATALOG_ENTRIES_MAX - 1);
    expect(() => parsePrivateCatalog(sized(PRIVATE_CATALOG_ENTRIES_MAX + 1))).toThrow(PRIVATE_CATALOG_ERROR);
  });

  it("adds the private apps' capability reports, each from one of its own entries read as an ops-v1 status", () => {
    const edit = (change: (value: Record<string, unknown> & typeof fixture) => void): string => {
      const value = structuredClone(fixture) as Record<string, unknown> & typeof fixture;
      Object.assign(first(value.registry.entries).status, { body: 'ops_v1', content_type: 'application/json' });
      change(value);
      return JSON.stringify(value);
    };
    const reports = [
      { source: 'demo-one', capability: 'backup', from: 'demo-one', counter: null },
      { source: 'demo-one', capability: 'restore_drill', from: 'demo-one', counter: 'restore_drill_age_hours' },
    ];
    // Without the field the registration adds none (a release that predates it).
    expect(homeCatalog(edit(() => undefined)).capabilities).toEqual(CAPABILITY_REPORTS);
    expect(
      homeCatalog(
        edit((value) => {
          value.capabilities = reports;
        }),
      ).capabilities,
    ).toEqual([...CAPABILITY_REPORTS, ...reports]);
    const one = reports[0];
    for (const capabilities of [
      'backup',
      [{ ...one, source: 'tasks' }],
      // demo-two's probe is not read as a status.
      [{ ...one, from: 'demo-two' }],
      [{ ...one, from: 'storage' }],
      [{ ...one, capability: 'switcher' }],
      [{ ...one, counter: 'Not a counter' }],
      [{ ...one, extra: true }],
      [one, one],
      Array.from({ length: PRIVATE_CAPABILITY_REPORTS_MAX + 1 }, (_, index) => ({
        ...one,
        counter: `c${String(index)}`,
      })),
    ])
      expect(() =>
        parsePrivateCatalog(
          edit((value) => {
            value.capabilities = capabilities;
          }),
        ),
      ).toThrow(PRIVATE_CATALOG_ERROR);
  });

  it("names each private entry's app directory, under private/ and once", () => {
    const edit = (roots: unknown): string => JSON.stringify({ ...structuredClone(fixture), fix_roots: roots });
    // Without the field the registration names none (a release that predates it).
    expect(homeCatalog(raw).fixRoots).toEqual({});
    const roots = [
      { entry: 'demo-one', root: 'private/demo' },
      { entry: 'demo-two', root: 'private/nested/demo-two' },
    ];
    expect(homeCatalog(edit(roots)).fixRoots).toEqual({
      'demo-one': 'private/demo',
      'demo-two': 'private/nested/demo-two',
    });
    const one = { entry: 'demo-one', root: 'private/demo' };
    for (const fixRoots of [
      'private/demo',
      [{ ...one, entry: 'tasks' }],
      [{ ...one, root: 'demo' }],
      [{ ...one, root: 'private' }],
      [{ ...one, root: 'private/../tasks' }],
      [{ ...one, root: 'private/Demo' }],
      [{ ...one, extra: true }],
      [one, one],
    ])
      expect(() => parsePrivateCatalog(edit(fixRoots))).toThrow(PRIVATE_CATALOG_ERROR);
  });

  it("makes the private apps' switcher rows from their places and page entries", () => {
    const places = [
      { entry: 'demo-two', order: 2 },
      { entry: 'demo-one', order: 1 },
    ];
    const withPlaces = (switcher: unknown) => JSON.stringify({ ...fixture, switcher });
    expect(homeCatalog(raw).shellApps).toEqual([]);
    expect(homeCatalog(withPlaces(places)).shellApps).toEqual([
      {
        id: 'demo-two',
        name: '演示two',
        group: 'money',
        icon: 'database',
        hue: 'blue',
        host: 'demo-two',
        path: '/',
        order: 2,
      },
      {
        id: 'demo-one',
        name: '演示one',
        group: 'money',
        icon: 'database',
        hue: 'blue',
        host: 'demo-one',
        path: '/',
        order: 1,
      },
    ]);
    const entries = fixture.registry.entries;
    const withEntry = (patch: Record<string, unknown>) =>
      JSON.stringify({
        ...fixture,
        registry: { ...fixture.registry, entries: [{ ...first(entries), ...patch }, ...entries.slice(1)] },
        switcher: [places[1]],
      });
    for (const switcher of [
      [{ entry: 'missing', order: 1 }],
      [{ entry: 'demo-one', order: 100 }],
      [{ entry: 'demo-one', order: 1.5 }],
      [{ entry: 'demo-one' }],
      [{ entry: 'demo-one', group: 'money', order: 1 }],
      [places[1], places[1]],
      {},
    ]) {
      expect(() => parsePrivateCatalog(withPlaces(switcher)), JSON.stringify(switcher)).toThrow(PRIVATE_CATALOG_ERROR);
    }
    // A page entry the switcher could not open, or one whose name a public app has.
    for (const patch of [
      { url: null },
      { url: 'https://demo-one.ziyixi.science/a?b' },
      { url: 'https://a.demo-one.ziyixi.science/' },
      { name: first(REGISTRY.entries).name },
      { domain: 'daily' },
      { domain: undefined },
    ]) {
      expect(() => parsePrivateCatalog(withEntry(patch)), JSON.stringify(patch)).toThrow(PRIVATE_CATALOG_ERROR);
    }
    expect(homeCatalog(withEntry({ url: 'https://demo-one.ziyixi.science/app/' })).shellApps[0]?.path).toBe('/app/');
  });

  it("lists the private apps' scheduled jobs after the public ones, and refuses a row that is no declared job", () => {
    const job = {
      id: 'demo-copy',
      entry: 'demo-one',
      title: '示例备份',
      schedule: '40 1,13 * * *',
      time_zone: 'Etc/UTC',
      timeout_minutes: 60,
      give_up_hours: 6,
    };
    const withJobs = (jobs: unknown) => JSON.stringify({ ...fixture, jobs });
    expect(homeCatalog(withJobs([job])).jobs).toEqual([...DECLARED_JOBS, job]);
    const { give_up_hours: _, ...unfinished } = job;
    for (const jobs of [
      {},
      [null],
      [unfinished],
      [{ ...job, note: 'x' }],
      [job, job],
      [{ ...job, id: first(DECLARED_JOBS).id }],
      [{ ...job, entry: first(REGISTRY.entries).id }],
      [{ ...job, title: '' }],
      [{ ...job, schedule: 'daily' }],
      [{ ...job, time_zone: '' }],
      [{ ...job, timeout_minutes: 0 }],
      [{ ...job, give_up_hours: 1.5 }],
      Array.from({ length: 33 }, (_unused, n) => ({ ...job, id: `demo-${String(n)}` })),
    ])
      expect(() => parsePrivateCatalog(withJobs(jobs)), JSON.stringify(jobs)).toThrow(PRIVATE_CATALOG_ERROR);
  });

  it("names the app behind each of the Model Router's private callers", () => {
    const withCallers = (callers: unknown) => JSON.stringify({ ...fixture, callers });
    expect(homeCatalog(raw).callerNames).toEqual({});
    expect(
      homeCatalog(
        withCallers([
          { caller: 'demo-app', entry: 'demo-one' },
          { caller: 'demo-jobs', entry: 'demo-two' },
        ]),
      ).callerNames,
    ).toEqual({ 'demo-app': '演示one', 'demo-jobs': '演示two' });
    for (const callers of [
      {},
      [{ caller: 'demo-app' }],
      [{ caller: 'demo-app', entry: 'missing' }],
      [{ caller: 'demo-app', entry: first(REGISTRY.entries).id }],
      [{ caller: 'Demo app', entry: 'demo-one' }],
      [
        { caller: 'demo-app', entry: 'demo-one' },
        { caller: 'demo-app', entry: 'demo-two' },
      ],
    ]) {
      expect(() => parsePrivateCatalog(withCallers(callers)), JSON.stringify(callers)).toThrow(PRIVATE_CATALOG_ERROR);
    }
  });

  it('travels as Worker secrets of at most 4 KiB each, cut between characters, and reads back whole', () => {
    expect(PRIVATE_CATALOG_CHUNK_NAMES[0]).toBe('PRIVATE_CATALOG');
    expect(PRIVATE_CATALOG_MAX_BYTES).toBe(32_768);
    const one = splitPrivateCatalog(raw);
    expect(one.PRIVATE_CATALOG).toBe(raw);
    expect(PRIVATE_CATALOG_CHUNK_NAMES.slice(1).map((name) => one[name])).toEqual(
      Array(7).fill(PRIVATE_CATALOG_UNUSED),
    );
    // A multi-byte text whose 4 KiB boundary falls inside a character keeps that character whole in the next part.
    const text = 'a' + '演'.repeat(3000);
    const parts = splitPrivateCatalog(text);
    const used = PRIVATE_CATALOG_CHUNK_NAMES.map((name) => parts[name]).filter(
      (part) => part !== PRIVATE_CATALOG_UNUSED,
    );
    expect(used).toHaveLength(3);
    for (const part of used)
      expect(new TextEncoder().encode(part).byteLength).toBeLessThanOrEqual(PRIVATE_CATALOG_CHUNK_BYTES);
    expect(joinPrivateCatalog(parts)).toBe(text);
    // The name the registration had as one secret still reads.
    expect(joinPrivateCatalog({ PRIVATE_CATALOG: raw })).toBe(raw);
    expect(joinPrivateCatalog({})).toBeUndefined();
    expect(joinPrivateCatalog({ PRIVATE_CATALOG: PRIVATE_CATALOG_UNUSED })).toBeUndefined();
    expect(homeCatalog(joinPrivateCatalog(splitPrivateCatalog(raw)))).toEqual(homeCatalog(raw));
  });

  it('refuses a part after an unused one, a part over 4 KiB, and a text no parts can hold', () => {
    expect(() => joinPrivateCatalog({ PRIVATE_CATALOG: 'a', PRIVATE_CATALOG_02: 'b' })).toThrow(PRIVATE_CATALOG_ERROR);
    expect(() => joinPrivateCatalog({ PRIVATE_CATALOG: 'x'.repeat(PRIVATE_CATALOG_CHUNK_BYTES + 1) })).toThrow(
      PRIVATE_CATALOG_ERROR,
    );
    expect(joinPrivateCatalog({ PRIVATE_CATALOG: 'x'.repeat(5000) }, 5120)).toHaveLength(5000);
    expect(() => splitPrivateCatalog('')).toThrow(PRIVATE_CATALOG_ERROR);
    expect(() => splitPrivateCatalog('x'.repeat(PRIVATE_CATALOG_MAX_BYTES + 1))).toThrow(PRIVATE_CATALOG_TOO_LARGE);
    expect(Object.keys(splitPrivateCatalog('x'.repeat(PRIVATE_CATALOG_MAX_BYTES)))).toEqual([
      ...PRIVATE_CATALOG_CHUNK_NAMES,
    ]);
  });

  it('takes a registration up to its bound whole and refuses one a byte larger by its own code', () => {
    const full = raw + ' '.repeat(PRIVATE_CATALOG_MAX_BYTES - new TextEncoder().encode(raw).byteLength);
    expect(homeCatalog(full).registry).toEqual(homeCatalog(raw).registry);
    expect(homeCatalog(full).privateBytes).toBe(PRIVATE_CATALOG_MAX_BYTES);
    expect(() => homeCatalog(`${full} `)).toThrow(PRIVATE_CATALOG_TOO_LARGE);
  });

  it('is a warning from three quarters of its bound on, before a release would be refused', () => {
    const at = (share: number) => catalogSizeConditions(Math.floor(PRIVATE_CATALOG_MAX_BYTES * share));
    expect(catalogSizeConditions(homeCatalog().privateBytes)).toEqual([]);
    expect(at(0.749)).toEqual([]);
    expect(at(0.75)).toEqual([
      { source: 'dashboard', code: CATALOG_NEAR_LIMIT_CODE, severity: 'warning', metrics: { percent: 75 } },
    ]);
    expect(at(1)).toMatchObject([{ metrics: { percent: 100 } }]);
  });

  it('validates optional salted release_units, workflows and endpoint_keys mappings', () => {
    const valid = JSON.stringify({
      ...fixture,
      release_units: [{ id: '0123456789abcdef', entry: 'demo-one' }],
      workflows: [{ id: 'abcdef0123456789', name: 'private_demo_cleanup', overdue_hours: 216 }],
      endpoint_keys: { 'https://demo-one.ziyixi.science/healthz': 'a'.repeat(64) },
    });
    const catalog = homeCatalog(valid);
    expect(catalog.releaseUnits).toEqual([{ id: '0123456789abcdef', entry: 'demo-one' }]);
    expect(catalog.privateWorkflows).toEqual([
      { id: 'abcdef0123456789', name: 'private_demo_cleanup', overdue_hours: 216 },
    ]);
    for (const bad of [
      { release_units: [{ id: 'not-hex', entry: 'demo-one' }] },
      { release_units: [{ id: '0123456789abcdef', entry: 'missing-entry' }] },
      {
        release_units: [
          { id: '0123456789abcdef', entry: 'demo-one' },
          { id: '0123456789abcdef', entry: 'demo-two' },
        ],
      },
      { workflows: [{ id: 'bad', name: 'private_demo', overdue_hours: 1 }] },
      { workflows: [{ id: 'abcdef0123456789', name: 'Bad Name', overdue_hours: 1 }] },
      { workflows: [{ id: 'abcdef0123456789', name: 'private_demo', overdue_hours: -1 }] },
      { endpoint_keys: { 'https://demo-one.ziyixi.science/healthz': 'not-hex64' } },
      { endpoint_keys: { 'https://other.example.com/healthz': 'a'.repeat(64) } },
      { endpoint_keys: { 'https://demo-one.ziyixi.science/other': 'a'.repeat(64) } },
    ]) {
      expect(() => parsePrivateCatalog(JSON.stringify({ ...fixture, ...bad }))).toThrow(PRIVATE_CATALOG_ERROR);
    }
  });
});

describe("the private apps' part of the system map", () => {
  const own = fixture.registry.entries[0]?.id ?? '';
  const withMap = (map: unknown) => JSON.stringify({ ...fixture, map });

  it('joins the public part, and is refused whole when a stop reads an unknown entry', () => {
    const stop = { id: 'sample', title: '样例', entry: own, column: 2, row: 4 };
    const link = { source: 'pages', target: 'sample', via: 4 };
    const { map } = homeCatalog(withMap({ stops: [stop], links: [link], base: [] }));
    expect(map.stops).toHaveLength(PUBLIC_MAP.stops.length + 1);
    expect(map.links.at(-1)).toEqual(link);
    const unknown = { ...stop, reading: { entry: 'nobody', counter: 'runs_today', kind: 'day', unit: '次' } };
    expect(() => parsePrivateCatalog(withMap({ stops: [unknown], links: [], base: [] }))).toThrow(
      PRIVATE_CATALOG_ERROR,
    );
  });
});
