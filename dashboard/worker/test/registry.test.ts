import inventory from '../src/account-inventory.json';
import { RESOURCE_IDENTITIES } from '../src/resource-identities.ts';
import opsReadme from '../../../contracts/ops-v1/README.md?raw';
import { describe, expect, it } from 'vitest';
import { OPS_LIMITS } from '../../../contracts/ops-v1/ops-v1.ts';
import { MAX_OUTBOUND_PER_REFRESH, MAX_OUTBOUND_PER_TICK, MAX_WORKER_CALLS } from '../src/api-types.ts';
import type { EntryDef, FlowDef, OperationDef, PublicProbe, RegistryDef, ResourceDef } from '../src/registry-types.ts';
import { ICON_KEYS } from '../src/idl.ts';
import {
  REGISTRY,
  entryOfScript,
  entryProbe,
  flowsOfScript,
  operationOf,
  outboundPerRefresh,
  outboundPerTick,
  resourceByMatch,
  roomAfterGuard,
  viewBodyBudget,
  workerCallsPerRefresh,
  workerCallsPerTick,
} from '../src/registry.ts';
import { PRIVATE_CATALOG_ENTRIES_MAX } from '../src/private-catalog.ts';
import { DECLARED_JOBS } from '../src/registry-jobs.ts';
import { registryBody, registryView } from '../src/registry-view.ts';
import { PUBLIC_MAP } from '../src/system-map.ts';
import { validateRegistry } from '../src/registry-check.ts';
import { cardOf, HOME_SOURCES } from '../src/signal-cards.ts';
import { LINK_ONLY_ENTRY, withLinkOnly } from './v2-fixtures.ts';
import { expectWire, VIEW_SCHEMAS } from './wire-conformance.ts';

/**
 * The signal codes each app documents in contracts/ops-v1/README.md ("Signal codes"), read from the
 * table itself so a new code in the contract fails here until it has a card, and a card fails here until the table names
 * its code.
 */
function contractSignals(): Record<string, string[]> {
  const table = opsReadme.split('Signal codes (severity):')[1] ?? '';
  const row = (label: string): string[] => {
    const line = table.split('\n').find((text) => text.startsWith(`| ${label} |`));
    if (line === undefined) throw new Error(`no "${label}" row in the ops-v1 signal table`);
    // Parentheses hold severities and metric names (`seconds_left`), not signal codes.
    return [...line.replace(/\([^)]*\)/g, '').matchAll(/`([a-z][a-z0-9_]*)`/g)].map((match) => match[1] as string);
  };
  const copies = row(
    'Tasks, Personal MCP, links, mailsort, watch, Money, Books, Piano, Programs, Memory, Traces, Todofy, Flows',
  );
  const drills = row('mailsort, Personal MCP, watch');
  const workloads = row('Newsletter, Codex gateway');
  return {
    // What a plugin reports for each app that uses it, but not every app does.
    '*': row('every app'),
    'mail-hero': [...row('Mail Hero')],
    todofy: [...row('Todofy'), ...copies],
    watch: [...row('watch'), ...copies, ...drills],
    fleet: row('Fleet'),
    newsletter: [...row('Newsletter'), ...workloads],
    'codex-gateway': [...row('Codex gateway'), ...workloads],
    'model-router': row('Model Router'),
    storage: [...row('Storage')],
    'newsletter-console': row('Newsletter console'),
    ui: row('ui'),
    tasks: [...row('Tasks'), ...copies],
    links: [...row('links'), ...copies],
    mailsort: [...row('mailsort'), ...copies, ...drills],
    recall: row('recall'),
    'personal-mcp': [...row('Personal MCP'), ...copies, ...drills],
    money: [...row('Money'), ...copies],
    books: [...row('Books'), ...copies],
    piano: [...row('Piano'), ...copies],
    traces: [...row('Traces'), ...copies],
    api: [...row('Programs'), ...copies],
    memory: [...row('Memory'), ...copies],
    flows: [...row('Flows'), ...copies],
  };
}

type Mutable<T> = {
  -readonly [K in keyof T]: T[K] extends readonly (infer U)[]
    ? Mutable<U>[]
    : T[K] extends object
      ? Mutable<T[K]>
      : T[K];
};

/** A mutable copy of the registry plus the synthetic link-only entry `link-demo`. */
function copy(): Mutable<RegistryDef> {
  return structuredClone(withLinkOnly()) as Mutable<RegistryDef>;
}

function entry(registry: Mutable<RegistryDef>, id: string): Mutable<EntryDef> {
  const found = registry.entries.find((e) => e.id === id);
  if (found === undefined) throw new Error(id);
  return found;
}

/** Drops the workers of an entry (to test the rules that need one). */
function withoutWorkers(registry: Mutable<RegistryDef>, id: string): void {
  registry.workers = registry.workers.filter((worker) => worker.entry !== id);
}

function flow(registry: Mutable<RegistryDef>, id: string): Mutable<FlowDef> {
  const found = registry.flows.find((f) => f.id === id);
  if (found === undefined) throw new Error(id);
  return found;
}

/** The apps the contract's table has no row of. A new one is added there or here. */
const UNLISTED = ['notion-publish'];

describe('the registry', () => {
  it('is valid, and has a card for every signal code the contract documents', () => {
    const known = contractSignals();
    expect(known['mail-hero']).toContain('endpoint_blocked');
    expect(known.todofy).toContain('gemini_budget_80');
    expect(known.watch).toContain('watches_broken');
    expect(known.recall).toContain('archive_behind');
    expect(validateRegistry(REGISTRY)).toEqual([]);
    const missing = Object.entries(known)
      .filter(([id]) => id !== '*')
      .flatMap(([id, codes]) =>
        codes.filter((code) => !REGISTRY.signals.some((card) => card.source === id && card.code === code)),
      );
    expect(missing).toEqual([]);
  });

  it('has no card of an app that the contract leaves out', () => {
    const known = contractSignals();
    // backup_verify_due is Home's, about an app of its own.
    const shared = [...(known['*'] ?? []), 'backup_verify_due'];
    const apps = REGISTRY.signals.filter((card) => !HOME_SOURCES.includes(card.source));
    // The contract's table has no row of these yet.
    const unlisted = new Set(apps.map(({ source }) => source).filter((source) => !(source in known)));
    expect([...unlisted].sort()).toEqual(UNLISTED);
    const undocumented = apps
      .filter(({ source, code }) => !unlisted.has(source) && ![...shared, ...(known[source] ?? [])].includes(code))
      .map((card) => `${card.source}/${card.code}`);
    expect(undocumented).toEqual([]);
  });

  it('has a card for a status that could not be read, of every app that has one', () => {
    const asked = REGISTRY.entries.filter(({ id, status }) => status.type === 'ops_v1' && !id.endsWith('-ops'));
    expect(asked.map(({ id }) => id)).toContain('newsletter');
    expect(asked.filter(({ id }) => cardOf(REGISTRY.signals, id, 'status_unavailable')?.source !== id)).toEqual([]);
  });

  it('registers the entries of the design, in their groups and order', () => {
    const byGroup = (group: string) =>
      REGISTRY.entries
        .filter((e) => e.group === group)
        .sort((a, b) => a.order - b.order)
        .map((e) => e.id);
    // The design's entries keep their groups and order; an app added since (tools/new_app.py) joins its group's end.
    const groups = {
      apps: [
        'mail-hero',
        'todofy',
        'links',
        'watch',
        'fleet',
        'mailsort',
        'recall',
        'newsletter-console',
        'tasks',
        'model-router',
        'storage',
      ],
      sites: ['website'],
      services: ['notion-publish', 'newsletter', 'personal-mcp', 'codex-gateway'],
      hidden: ['home', 'self-hosted', 'platform-runtime', 'kv-store', 'books-convert'],
    };
    for (const [group, ids] of Object.entries(groups)) expect(byGroup(group).slice(0, ids.length)).toEqual(ids);
    const status = Object.fromEntries(REGISTRY.entries.map((e) => [e.id, e.status.type]));
    // An app added since reports ops-v1, as the one tools/new_app.py makes does.
    const designedIds = Object.values(groups).flat();
    for (const [id, type] of Object.entries(status)) {
      if (designedIds.includes(id)) continue;
      // One made for the VPS (--target vps) is read through Fleet and stays hidden.
      if (byGroup('hidden').includes(id)) expect(type, id).toBe('none');
      else expect(type, id).toBe('ops_v1');
    }
    expect(status).toMatchObject({
      'mail-hero': 'ops_v1',
      todofy: 'ops_v1',
      links: 'ops_v1',
      watch: 'ops_v1',
      website: 'public_http',
      'notion-publish': 'ops_v1',
      newsletter: 'ops_v1',
      fleet: 'ops_v1',
      mailsort: 'ops_v1',
      recall: 'ops_v1',
      tasks: 'ops_v1',
      home: 'self',
      'self-hosted': 'none',
      'platform-runtime': 'none',
      'personal-mcp': 'ops_v1',
      'codex-gateway': 'ops_v1',
      'model-router': 'ops_v1',
      // The console's own availability through its Ops entrypoint; the engine's status comes through Fleet.
      'newsletter-console': 'ops_v1',
      storage: 'ops_v1',
    });
  });

  it("names Newsletter's engine and console apart, and keeps its archive out of its flow (a copy, not a stage)", () => {
    const byId = (id: string) => REGISTRY.entries.find((e) => e.id === id);
    expect(byId('newsletter')).toMatchObject({ name: 'Newsletter 引擎', group: 'services', url: null });
    expect(byId('newsletter')?.description).toContain('思源笔记里有存档');
    expect(byId('newsletter-console')).toMatchObject({
      name: '每日简报',
      group: 'apps',
      access: true,
      status: { type: 'ops_v1', binding: 'NEWSLETTER_CONSOLE', guard: false },
    });
    const newsletter = REGISTRY.flows.find((f) => f.id === 'daily-newsletter');
    // Stage ids stay stable for reminders already targeted at them.
    expect(newsletter?.stages.map((s) => [s.id, s.name, s.entry])).toEqual([
      ['report', '个人事项', 'todofy'],
      ['fetch', '采编与投递', 'newsletter'],
    ]);
    expect(newsletter?.description).toContain('思源笔记里有存档');
  });

  it('calls an app by the name the switcher has for it in everything Home shows of the catalogue', () => {
    const other =
      /\b(?:Todofy|Mail Hero|Mailsort|Tasks|Storage|Fleet|Watch|Model Router|Router|Recall|Personal MCP)\b|Newsletter(?! 引擎)|邮件(?:收取|分拣)|个人助手/;
    const said = [
      ...REGISTRY.entries.flatMap(({ id, name, description }) => [`${id}: ${name}`, `${id}: ${description}`]),
      ...REGISTRY.resources.map(({ id, name }) => `${id}: ${name}`),
      ...REGISTRY.flows.flatMap(({ id, name, description, stages, canary }) =>
        [name, description, canary?.scope_note, ...stages.flatMap((stage) => [stage.name, stage.note])].map(
          (text) => `${id}: ${text ?? ''}`,
        ),
      ),
      ...PUBLIC_MAP.stops.map(({ id, title }) => `${id}: ${title}`),
      ...DECLARED_JOBS.map(({ id, title }) => `${id}: ${title}`),
      ...REGISTRY.operations.map(({ entry, id, title, description }) => `${entry} ${id}: ${title} ${description}`),
    ];
    // Known: a job and an operation of the assistant's tools; a repaired one leaves this list.
    expect(said.filter((text) => other.test(text)).map((text) => text.split(':')[0])).toEqual([
      'personal-mcp-backup',
      'personal-mcp shed',
    ]);
  });

  it('gives no tile with a health level an accent that reads as a status colour', () => {
    // design-v2 §7: status colours only inside shape + word marks. Rose's chip next to ● 正常 reads as ■ 故障.
    const judged = REGISTRY.entries.filter(
      (e) => e.group !== 'hidden' && e.status.type !== 'none' && e.status.type !== 'link_only',
    );
    expect(judged.map((e) => e.id)).toEqual(expect.arrayContaining(['links', 'watch']));
    for (const e of judged) expect(e.accent, e.id).not.toBe('rose');
    expect(REGISTRY.entries.find((e) => e.id === 'links')?.accent).toBe('slate');
  });

  it('maps scripts to entries and to the flows they take part in (many-to-many)', () => {
    expect(entryOfScript('todofy-core')).toBe('todofy');
    expect(entryOfScript('ziyixi-notion-publish')).toBe('notion-publish');
    expect(entryOfScript('ziyixi-website')).toBe('website');
    expect(entryOfScript('new-worker')).toBeUndefined();
    expect(flowsOfScript('mail-hero')).toEqual(['mail-to-task']);
    expect(flowsOfScript('todofy')).toEqual(['mail-to-task', 'daily-newsletter']);
    expect(flowsOfScript('todofy-core')).toEqual(['mail-to-task', 'gtd']);
    expect(flowsOfScript('tasks')).toEqual(['gtd']);
    expect(flowsOfScript('watch')).toEqual(['web-watch']);
    expect(flowsOfScript('home')).toEqual([]);
    expect(flowsOfScript('ziyixi-notion-publish')).toEqual(['site-publish']);
  });

  it('maps every resource by its GraphQL identifier', () => {
    // D1 and Durable Object identifiers come from config/resources.toml. A new account records its databases at
    // bootstrap's `cloud` and no namespace before `finalize`; an unrecorded resource stays registered, unmatched.
    const byIdentity = (kind: ResourceDef['kind'], id: string): ResourceDef | undefined => {
      const recorded = RESOURCE_IDENTITIES[id];
      return recorded
        ? resourceByMatch(kind, recorded)
        : REGISTRY.resources.find((r) => r.id === id && r.match === null);
    };
    expect(resourceByMatch('r2', 'mail-hero-store')?.entry).toBe('mail-hero');
    expect(resourceByMatch('r2', 'todofy-backups')?.entry).toBe('todofy');
    expect(resourceByMatch('r2', 'mail-hero-backups')?.id).toBe('mail-hero-backup');
    expect(byIdentity('d1', 'mail-hero-db')?.id).toBe('mail-hero-db');
    expect(byIdentity('d1', 'todofy-db')?.id).toBe('todofy-db');
    expect(byIdentity('do', 'mail-coordinator')?.id).toBe('mail-coordinator');
    expect(byIdentity('do', 'todofy-core-do')?.id).toBe('todofy-core-do');
    expect(byIdentity('do', 'home-state')?.id).toBe('home-state');
    // The links app: its Worker and D1 database, under its tile (no flow takes part).
    expect(byIdentity('d1', 'links-db')).toMatchObject({
      id: 'links-db',
      entry: 'links',
    });
    expect(entryOfScript('links')).toBe('links');
    expect(flowsOfScript('links')).toEqual([]);
    expect(entryOfScript('personal-mcp')).toBe('personal-mcp');
    expect(flowsOfScript('personal-mcp')).toEqual([]);
    expect(REGISTRY.entries.find((e) => e.id === 'personal-mcp')).toMatchObject({
      group: 'services',
      access: true,
      status: { type: 'ops_v1', binding: 'PERSONAL_MCP', guard: true },
    });
    expect(resourceByMatch('r2', 'someone-elses-bucket')).toBeUndefined();
    // Not an app of the monorepo: the self-hosted servers' backups, named under a hidden entry.
    expect(resourceByMatch('r2', 'vultr-backup')).toMatchObject({
      id: 'vps-backup',
      name: 'VPS 备份',
      entry: 'self-hosted',
    });
    expect(REGISTRY.entries.find((e) => e.id === 'self-hosted')).toMatchObject({
      group: 'hidden',
      url: null,
      status: { type: 'none' },
    });
    expect(REGISTRY.workers.filter((w) => w.entry === 'self-hosted')).toEqual([]);
    // Only an app before its first release awaits its namespace's capture (inventory.py FIRST_DEPLOY_PENDING), except on
    // a new account before `finalize`, where every namespace does and nothing else.
    const namespaces = REGISTRY.resources.filter((r) => r.kind === 'do').map((r) => r.id);
    const fresh = namespaces.every((id) => !RESOURCE_IDENTITIES[id]);
    const pending = [
      'storage-state',
      'money-state',
      'books-state',
      'piano-state',
      'traces-state',
      'api-state',
      'memory-state',
      'flows-state',
    ].filter((id) => !RESOURCE_IDENTITIES[id]);
    const unmatched = REGISTRY.resources.filter((r) => r.match === null).map((r) => r.id);
    expect(unmatched).toEqual(fresh ? namespaces : pending);
    expect(entryOfScript('storage')).toBe('storage');
    expect(REGISTRY.resources.find((r) => r.id === 'storage-state')).toMatchObject({
      kind: 'do',
      entry: 'storage',
      script: 'storage',
    });
    expect(byIdentity('do', 'tasks-jobs')).toMatchObject({
      id: 'tasks-jobs',
      kind: 'do',
      entry: 'tasks',
      script: 'tasks',
    });
    expect(byIdentity('do', 'links-backup')).toMatchObject({
      id: 'links-backup',
      kind: 'do',
      entry: 'links',
      script: 'links',
    });
    expect(REGISTRY.resources.find((r) => r.id === 'recall-state')).toMatchObject({
      kind: 'do',
      entry: 'recall',
      script: 'recall',
    });
    expect(resourceByMatch('r2', 'recall-store')).toMatchObject({ id: 'recall-store', entry: 'recall' });
    expect(REGISTRY.resources.find((r) => r.id === 'mailsort-state')).toMatchObject({
      kind: 'do',
      entry: 'mailsort',
      script: 'mailsort',
    });
    expect(REGISTRY.entries.find((entry) => entry.id === 'mailsort')?.status).toMatchObject({
      type: 'ops_v1',
      guard: false,
    });
    expect(REGISTRY.resources.find((r) => r.id === 'fleet-state')).toMatchObject({
      kind: 'do',
      entry: 'fleet',
      script: 'fleet',
    });
    expect(byIdentity('do', 'watch-state')).toMatchObject({
      id: 'watch-state',
      entry: 'watch',
    });
    expect(byIdentity('do', 'personal-mcp-subscriptions')).toMatchObject({
      id: 'personal-mcp-subscriptions',
      kind: 'do',
      entry: 'personal-mcp',
      script: 'personal-mcp',
    });
  });

  it("declares the guard as the operation shed of exactly the guarded entries, within ops-v1's bound", () => {
    const guarded = REGISTRY.entries.filter((e) => e.status.type === 'ops_v1' && e.status.guard).map((e) => e.id);
    expect(guarded).toEqual(['mail-hero', 'todofy', 'watch', 'personal-mcp']);
    const shed = REGISTRY.operations.filter((op) => op.method === 'set_guard');
    expect(shed.map((op) => op.entry)).toEqual(guarded);
    for (const op of shed) {
      expect(op).toMatchObject({
        id: 'shed',
        tier: 'T1',
        undo: 'expires',
        until_max_hours: OPS_LIMITS.guardMaxAheadSeconds / 3600,
        target: null,
        per_utc_day: null,
        via: null,
        cost: { source_requests: 0, storage_requests: 0, model_microusd: 0 },
        expected_signals: [
          { source: op.entry, code: 'guard_shed' },
          { source: 'dashboard', code: 'guard_shed' },
        ],
      });
    }
    expect(operationOf('mail-hero', 'shed')).toBe(shed[0]);
    expect(operationOf('fleet', 'shed')).toBeUndefined();
    expect(operationOf('mail-hero', 'unknown')).toBeUndefined();
  });

  it('keeps the tick within its outbound and Worker call budgets', () => {
    const ops = REGISTRY.entries.filter((entry) => entry.status.type === 'ops_v1');
    const guarded = ops.filter((entry) => entry.status.type === 'ops_v1' && entry.status.guard);
    const probes = REGISTRY.entries.filter((entry) => entryProbe(entry) !== null);
    // Each Ops entry, the relay's sync evidence and each probe (the website's, and the links app's beside its status).
    expect(outboundPerRefresh()).toBe(ops.length + 1 + probes.length);
    // A private catalog's probes join every refresh and tick: keep room for the most entries Home accepts, one probe each.
    expect(outboundPerRefresh() + PRIVATE_CATALOG_ENTRIES_MAX).toBeLessThanOrEqual(MAX_OUTBOUND_PER_REFRESH);
    // Those, GraphQL, each guarded entry's setGuard, one canary's 2 calls, 12 drift calls, at most 8 GitHub Actions reads
    // (the one in turn, the 5 failing workflows read least recently and 2 failed runs' jobs), 1 read of the CI and infrastructure merges, 1
    // of the repository layout, 1 of the production ledger and 1 service's refused settings.
    expect(outboundPerTick()).toBe(outboundPerRefresh() + 1 + guarded.length + 2 + 12 + 8 + 1 + 1 + 1 + 1);
    expect(outboundPerTick() + PRIVATE_CATALOG_ENTRIES_MAX).toBeLessThanOrEqual(MAX_OUTBOUND_PER_TICK);
    // Into other Workers: the status reads and setGuard always fit. Cloudflare runs at most 32 Workers for one request.
    expect(workerCallsPerTick()).toBe(ops.length + 1 + guarded.length);
    expect(workerCallsPerTick()).toBeLessThanOrEqual(MAX_WORKER_CALLS);
    expect(MAX_WORKER_CALLS).toBeLessThan(32);
  });

  it('lets the canary and then the refused settings wait when a full tick changes every guard', () => {
    expect(roomAfterGuard(0)).toEqual({ canary: true, settings: true });
    const left = MAX_WORKER_CALLS - workerCallsPerRefresh();
    expect(roomAfterGuard(left - 3)).toEqual({ canary: true, settings: true });
    expect(roomAfterGuard(left - 2)).toEqual({ canary: true, settings: false });
    expect(roomAfterGuard(left - 1)).toEqual({ canary: false, settings: false });
    expect(roomAfterGuard(left)).toEqual({ canary: false, settings: false });
  });

  it('serves a public view without bindings or probe URLs, within its budget', () => {
    const body = registryBody('abc123');
    expect(body).toBe(JSON.stringify(registryView('abc123')));
    expectWire(VIEW_SCHEMAS.registry, body);
    expectWire(VIEW_SCHEMAS.registry, registryView('abc123', withLinkOnly()));
    expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(viewBodyBudget('registry'));
    const config = JSON.stringify({ ...registryView('abc123'), signals: [] });
    expect(config).not.toContain('MAIL_HERO');
    // Nor are the probes, the links app's outside Access beside its Ops status included.
    for (const probe of ['build-info', 'manifest.webmanifest', 'robots.txt', 'content_type', 'outside_access', 'probe'])
      expect(config).not.toContain(probe);
    expect(config).not.toContain('GitHub');
    const view = registryView('abc123');
    expect(view.entries.find((e) => e.id === 'links')).toMatchObject({
      status_type: 'ops_v1',
      url: 'https://s.ziyixi.science/_/',
      host: 's.ziyixi.science',
      access: true,
      scripts: ['links'],
    });
    const linkOnly = registryView('abc123', withLinkOnly()).entries.find((e) => e.id === LINK_ONLY_ENTRY.id);
    expect(linkOnly).toMatchObject({ status_type: 'link_only', host: 'link-demo.ziyixi.science', scripts: [] });
    expect(linkOnly).not.toHaveProperty('status');
    expect(view.entries.find((e) => e.id === 'todofy')?.scripts).toEqual(['todofy', 'todofy-core']);
    expect(view.workers.find((w) => w.script === 'todofy')?.flows).toEqual(['mail-to-task', 'daily-newsletter']);
    for (const icon of view.entries.map((e) => e.icon)) expect(ICON_KEYS).toContain(icon);
  });
});

describe('validateRegistry', () => {
  const problems = (registry: Mutable<RegistryDef>) => validateRegistry(registry);

  it('accepts a link-only entry (the synthetic link-demo of these tests)', () => {
    expect(problems(copy())).toEqual([]);
  });

  it('rejects duplicate ids, unknown references and a script in two entries', () => {
    const r = copy();
    r.entries.push({ ...entry(r, 'link-demo'), order: 9 });
    r.workers.push({ script: 'mail-hero', entry: 'todofy', role: '重复' });
    r.workers.push({ script: 'orphan', entry: 'nowhere', role: '未知' });
    const found = problems(r);
    expect(found).toContain('entry link-demo: duplicate id');
    expect(found).toContain('worker mail-hero: belongs to more than one entry');
    expect(found).toContain('worker orphan: unknown entry nowhere');
  });

  it('accepts only https URLs of the owner zone without query, port or userinfo', () => {
    for (const [url, problem] of [
      ['http://link-demo.ziyixi.science/', 'not https'],
      ['https://link-demo.ziyixi.science/x', 'path must be / or a directory ending in /'],
      ['https://link-demo.ziyixi.science/_//', 'path must be / or a directory ending in /'],
      ['https://link-demo.ziyixi.science/?a=1', 'query or fragment'],
      ['https://user@link-demo.ziyixi.science/', 'userinfo'],
      ['https://link-demo.ziyixi.science:8443/', 'explicit port'],
      ['https://example.com/', 'host outside ziyixi.science'],
      ['https://192.0.2.1/', 'host is not a lowercase domain'],
    ] as const) {
      const r = copy();
      entry(r, 'link-demo').url = url;
      expect(
        problems(r).some((p) => p.startsWith('entry link-demo url') && p.includes(problem)),
        url,
      ).toBe(true);
    }
  });

  it('accepts a directory of the host as a tile link (the links launcher /_/)', () => {
    const r = copy();
    entry(r, 'link-demo').url = 'https://link-demo.ziyixi.science/_/';
    expect(problems(r)).toEqual([]);
  });

  it('refuses anything that looks private', () => {
    for (const text of [
      'owner@example.com 的站点',
      '在 10.0.0.2 上',
      'localhost 服务',
      '需要 token',
      '0123456789abcdef0123456789abcdef',
    ]) {
      const r = copy();
      entry(r, 'newsletter').description = text;
      expect(
        problems(r).some((p) => p.startsWith('privacy:')),
        text,
      ).toBe(true);
    }
  });

  it('accepts real D1 and DO identifiers in `match`, and still refuses them anywhere else (C1)', () => {
    const r = copy();
    const d1 = r.resources.find((res) => res.id === 'mail-hero-db') as { match: string | null; todo?: string };
    const ns = r.resources.find((res) => res.id === 'home-state') as { match: string | null; todo?: string };
    d1.match = '8f14e45f-ceea-467a-9575-0123456789ab';
    delete d1.todo;
    ns.match = 'a'.repeat(32);
    delete ns.todo;
    expect(problems(r)).toEqual([]);
    // The same strings in a description are still an account-like identifier.
    for (const text of ['8f14e45f-ceea-467a-9575-0123456789ab', 'a'.repeat(32)]) {
      const leaked = copy();
      entry(leaked, 'newsletter').description = text;
      expect(problems(leaked)).toContain('privacy: the registry contains a account-like identifier');
    }
    // A malformed match is refused by its format check.
    const bad = copy();
    const badD1 = bad.resources.find((res) => res.id === 'mail-hero-db') as { match: string | null; todo?: string };
    badD1.match = 'not-a-uuid';
    expect(problems(bad)).toContain('resource mail-hero-db: D1 UUID');
  });

  it('checks status sources against kinds, workers and Access', () => {
    const r = copy();
    entry(r, 'link-demo').status = {
      type: 'public_http',
      url: 'https://link-demo.ziyixi.science/',
      expect: [200],
      enabled: true,
    };
    entry(r, 'newsletter').status = { type: 'analytics', max_idle_hours: 26 };
    const found = problems(r);
    expect(found).toContain('entry link-demo: an Access-protected host cannot be probed publicly');
    expect(found).toContain('entry newsletter: analytics needs a worker');
    // Declaring the path outside Access (and the rest of what that needs) is what allows it.
    const exempt = copy();
    entry(exempt, 'link-demo').status = {
      type: 'public_http',
      url: 'https://link-demo.ziyixi.science/robots.txt',
      expect: [200],
      content_type: 'text/plain',
      outside_access: true,
      enabled: true,
    };
    expect(problems(exempt).filter((problem) => !problem.startsWith('budget:'))).toEqual([]);
    const linkOnly = copy();
    entry(linkOnly, 'link-demo').tile_metric = { kind: 'latency' };
    expect(problems(linkOnly)).toContain('entry link-demo: tile_metric latency does not fit status link_only');
  });

  it('needs every status none to declare its reason and a short Chinese note', () => {
    const declared = REGISTRY.entries.flatMap((e) =>
      e.status.type === 'none' ? [[e.id, e.status.reason] as const] : [],
    );
    // A service on the VPS that comes with its app.toml says via_fleet; the account's own things are resource_only.
    expect(new Set(declared.map(([, reason]) => reason))).toEqual(new Set(['via_fleet', 'resource_only']));
    expect(Object.fromEntries(declared)).toMatchObject({
      'books-convert': 'via_fleet',
      'kv-store': 'via_fleet',
      'platform-runtime': 'via_fleet',
      'self-hosted': 'resource_only',
    });
    for (const [status, problem] of [
      [{ type: 'none', reason: 'later', note: '合成的说明' }, 'entry storage: unknown reason later for none'],
      [{ type: 'none', reason: 'binding_pending', note: '' }, 'entry storage: none needs a short Chinese note'],
      [{ type: 'none', reason: 'binding_pending', note: 'pending' }, 'entry storage: none needs a short Chinese note'],
      [
        { type: 'none', reason: 'binding_pending', note: '长'.repeat(41) },
        'entry storage: none needs a short Chinese note',
      ],
      [
        { type: 'none', reason: 'binding_pending', note: '合成\u200b说明' },
        'entry storage: none needs a short Chinese note',
      ],
    ] as const) {
      const r = copy();
      entry(r, 'storage').status = status as unknown as Mutable<EntryDef>['status'];
      expect(problems(r), status.note).toContain(problem);
    }
  });

  it('allows a probe of an Access-protected host only where the login redirect can never pass as healthy', () => {
    type Probe = Mutable<PublicProbe>;
    type Ops = Extract<Mutable<EntryDef>['status'], { type: 'ops_v1' }>;
    const cases: [(probe: Probe) => void, string][] = [
      [(p) => delete p.content_type, 'entry links: a probe outside Access needs content_type'],
      [(p) => (p.expect = [200, 302]), 'entry links: a probe outside Access expects 2xx only'],
      [
        (p) => (p.url = 'https://s.ziyixi.science/_/'),
        'entry links: a probe outside Access cannot be the Access-protected url',
      ],
      [
        (p) => (p.url = 'https://elsewhere.ziyixi.science/robots.txt'),
        "entry links: a probe outside Access is on the entry's own host",
      ],
      [(p) => delete p.outside_access, 'entry links: an Access-protected host cannot be probed publicly'],
      [
        (p) => (p.content_type = 'Application/JSON; charset=utf-8'),
        'entry links: content_type is not a lowercase media type',
      ],
    ];
    expect(problems(copy())).toEqual([]);
    for (const [change, problem] of cases) {
      // The links app's probe beside its Ops status, and the same probe as a public_http status of its own.
      const besideOps = copy();
      const ops = entry(besideOps, 'links').status as Ops;
      const probe: Probe = { ...(ops.probe as Probe) };
      change(probe);
      ops.probe = probe;
      expect(problems(besideOps), problem).toContain(problem);
      const alone = copy();
      entry(alone, 'links').status = { type: 'public_http', ...probe, enabled: true };
      alone.signals = alone.signals.filter((card) => card.source !== 'links');
      expect(problems(alone), problem).toContain(problem);
    }
    // The probe's latency is the tile's metric only while there is a probe; it needs the app's own Worker.
    const unprobed = copy();
    delete (entry(unprobed, 'links').status as Ops).probe;
    expect(problems(unprobed)).toContain('entry links: tile_metric latency does not fit status ops_v1');
    const workerless = copy();
    withoutWorkers(workerless, 'links');
    expect(problems(workerless)).toContain('entry links: a probe beside ops_v1 needs a worker');
    // A public host never claims to be outside Access, and error_rate needs Workers to judge.
    const site = copy();
    entry(site, 'website').status = {
      type: 'public_http',
      url: 'https://www.ziyixi.science/build-info.json',
      expect: [200],
      outside_access: true,
      error_rate: true,
      enabled: true,
    };
    withoutWorkers(site, 'website');
    const found = problems(site);
    expect(found).toContain('entry website: outside_access is only for an Access-protected host');
    expect(found).toContain('entry website: error_rate needs a worker');
  });

  it('reads an OpsStatus body only from a public_http probe that answers JSON with 200, whose entry may then name its signals', () => {
    type Probe = Mutable<PublicProbe>;
    type Ops = Extract<Mutable<EntryDef>['status'], { type: 'ops_v1' }>;
    const PROBE: Probe = {
      url: 'https://probe-demo.ziyixi.science/healthz/ops',
      expect: [200],
      content_type: 'application/json',
      outside_access: true,
      body: 'ops_v1',
    };
    const asStatus = (change: (probe: Probe) => void): Mutable<RegistryDef> => {
      const r = copy();
      const probe: Probe = { ...PROBE, expect: [...PROBE.expect] };
      change(probe);
      r.entries.push({
        ...entry(r, 'link-demo'),
        id: 'probe-demo',
        url: 'https://probe-demo.ziyixi.science/',
        order: 99,
        status: { type: 'public_http', ...probe, enabled: true },
        tile_metric: { kind: 'counter', name: 'backup_age_hours' },
        app_only_signals: ['backup_stale'],
      });
      return r;
    };
    expect(problems(asStatus(() => undefined))).toEqual([]);
    expect(problems(asStatus((p) => (p.content_type = 'text/plain')))).toContain(
      'entry probe-demo: an ops_v1 body needs content_type application/json',
    );
    expect(problems(asStatus((p) => (p.expect = [200, 204])))).toContain(
      'entry probe-demo: an ops_v1 body expects 200 only',
    );
    // Beside an ops_v1 status the app answers itself: a probe there never reads a body.
    const beside = copy();
    const ops = entry(beside, 'links').status as Ops;
    ops.probe = { ...(ops.probe as Probe), content_type: 'application/json', body: 'ops_v1' };
    expect(problems(beside)).toContain('entry links: an ops_v1 body is only for a public_http status');
    // Without a body, a probe's entry names no signals and shows no counter.
    const found = problems(asStatus((p) => delete p.body));
    expect(found).toContain('entry probe-demo: signals need an ops_v1 status');
    expect(found).toContain('entry probe-demo: tile_metric counter does not fit status public_http');
  });

  it('checks stages: entries, workers, holds and notes', () => {
    const r = copy();
    const mail = flow(r, 'mail-to-task');
    const tasks = mail.stages.find((s) => s.id === 'tasks');
    const forward = mail.stages.find((s) => s.id === 'forward');
    if (tasks === undefined || forward === undefined) throw new Error('stages');
    tasks.workers = ['mail-hero'];
    tasks.hold_signals = ['not_a_signal_here'];
    delete forward.note;
    flow(r, 'site-publish').stages[1] = { id: 'publish', name: '发布', entry: 'website', signals: ['parse_failed'] };
    const found = problems(r);
    expect(found).toContain('flow mail-to-task stage tasks: worker mail-hero is not a worker of todofy');
    expect(found).toContain('flow mail-to-task stage tasks: hold signal not_a_signal_here is not one of its signals');
    expect(found).toContain('flow mail-to-task stage forward: an unmonitored stage says why (note)');
    expect(found).toContain('flow site-publish stage publish: signals and counters need an ops_v1 entry');
  });

  it('checks cards: one per source and code, of an entry or of Home, on a stage of its own entry', () => {
    const r = copy();
    const card = (source: string, code: string) => {
      const found = r.signals.find((one) => one.source === source && one.code === code);
      if (found === undefined) throw new Error(`${source}/${code}`);
      return found;
    };
    r.signals.push({ ...card('mail-hero', 'policy_error') }, { ...card('*', 'app_down'), source: 'nobody' });
    card('mail-hero', 'parse_failed').stage = 'mail-to-task/consume';
    card('todofy', 'due_backlog').stage = 'mail-to-task/nowhere';
    const found = problems(r);
    expect(found).toContain('card mail-hero/policy_error: twice');
    expect(found).toContain('card nobody/app_down: unknown source');
    expect(found).toContain('card mail-hero/parse_failed: mail-to-task/consume is no stage of mail-hero');
    expect(found).toContain('card todofy/due_backlog: mail-to-task/nowhere is no stage of todofy');
  });

  it('checks resources: owners, DO scripts, identifier shapes and TODO notes', () => {
    const r = copy();
    const d1 = r.resources.find((x) => x.id === 'mail-hero-db') as Mutable<ResourceDef>;
    d1.match = 'not-a-uuid';
    const home = r.resources.find((x) => x.id === 'home-state') as Mutable<ResourceDef>;
    home.script = 'todofy';
    // A placeholder without a note on where its identifier comes from is refused.
    const backup = r.resources.find((x) => x.id === 'mail-hero-backup') as Mutable<ResourceDef>;
    backup.match = null;
    delete backup.todo;
    const found = problems(r);
    expect(found).toContain('resource mail-hero-db: D1 UUID');
    expect(found).toContain('resource home-state: script must be a worker of its entry');
    expect(found).toContain('resource mail-hero-backup: a TODO placeholder says where the identifier comes from');
  });

  it('checks operations: entries, codes, tiers, bounds, who may ask and the signals a run causes', () => {
    const r = copy();
    const base: Mutable<OperationDef> = {
      entry: 'mail-hero',
      id: 'synthetic_run',
      title: '合成操作',
      description: '合成的操作',
      method: 'run_op',
      tier: 'T1',
      undo: 'idempotent',
      until_max_hours: null,
      effect_mode: null,
      target: null,
      per_utc_day: null,
      via: null,
      cost: { source_requests: 0, storage_requests: null, model_microusd: 0 },
      expected_signals: [
        { source: 'mail-hero', code: 'backup_active' },
        { source: 'dashboard', code: 'guard_shed' },
      ],
    };
    expect(problems({ ...r, operations: [...r.operations, base] })).toEqual([]);
    const byHand = { ...base, tier: 'T2', undo: 'manual', effect_mode: 'synthetic_off' } as const;
    expect(problems({ ...r, operations: [...r.operations, byHand] })).toEqual([]);
    // An entry whose Ops entrypoint a later release binds may already declare one (Home reaches none yet).
    expect(
      problems({ ...r, operations: [...r.operations, { ...base, entry: 'newsletter-console', expected_signals: [] }] }),
    ).toEqual([]);
    const cases: [Partial<Mutable<OperationDef>>, string][] = [
      [{ entry: 'nowhere' }, 'operation nowhere:synthetic_run: unknown entry'],
      [{ id: 'Synthetic-Run' }, 'operation mail-hero:Synthetic-Run: id pattern'],
      [{ title: '' }, 'operation mail-hero:synthetic_run: title length'],
      [{ description: '长'.repeat(161) }, 'operation mail-hero:synthetic_run: description length'],
      [{ undo: 'expires' }, 'operation mail-hero:synthetic_run: until_max_hours exactly when it expires'],
      [{ undo: 'expires', until_max_hours: 721 }, 'operation mail-hero:synthetic_run: until_max_hours'],
      [{ undo: 'manual' }, 'operation mail-hero:synthetic_run: a T1 operation undoes itself'],
      // A mode names how Home sees a change put back: only one undone by hand has it, on an entry with an ops-v1 status.
      [
        { effect_mode: 'synthetic_off' },
        "operation mail-hero:synthetic_run: effect_mode is a mode of the entry's ops-v1 status, for a change undone by hand",
      ],
      [
        { tier: 'T2', undo: 'manual', effect_mode: 'Synthetic-Off' },
        "operation mail-hero:synthetic_run: effect_mode is a mode of the entry's ops-v1 status, for a change undone by hand",
      ],
      [
        { entry: 'home', method: 'home', tier: 'T2', undo: 'manual', effect_mode: 'synthetic_off' },
        "operation home:synthetic_run: effect_mode is a mode of the entry's ops-v1 status, for a change undone by hand",
      ],
      [{ target: 'none' }, 'operation mail-hero:synthetic_run: target kind'],
      [{ per_utc_day: 0 }, 'operation mail-hero:synthetic_run: per_utc_day'],
      [{ via: ['owner_home', 'owner_home'] }, 'operation mail-hero:synthetic_run: via'],
      [{ via: ['home', 'agent', 'owner_mcp', 'owner_home'] }, 'operation mail-hero:synthetic_run: via'],
      [{ via: ['owner_home'] }, "operation mail-hero:synthetic_run: a T1 operation is the agent's to run"],
      [
        { cost: { source_requests: -1, storage_requests: null, model_microusd: 0 } },
        'operation mail-hero:synthetic_run: cost source_requests',
      ],
      [
        { cost: { source_requests: 0, storage_requests: null, model_microusd: null } },
        'operation mail-hero:synthetic_run: a T1 operation declares its model spend cap',
      ],
      [
        { expected_signals: [{ source: 'todofy', code: 'guard_shed' }] },
        'operation mail-hero:synthetic_run: expected signal source todofy',
      ],
      [
        { expected_signals: [{ source: 'mail-hero', code: 'not_placed' }] },
        'operation mail-hero:synthetic_run: expected signal not_placed has no card',
      ],
      [
        {
          expected_signals: [
            { source: 'dashboard', code: 'a' },
            { source: 'dashboard', code: 'a' },
          ],
        },
        'operation mail-hero:synthetic_run: expected signal twice',
      ],
      [{ entry: 'website' }, "operation website:synthetic_run: run_op needs the entry's own Ops binding (or none yet)"],
      [
        { entry: 'newsletter' },
        "operation newsletter:synthetic_run: run_op needs the entry's own Ops binding (or none yet)",
      ],
      // Fleet's view of the platform runtime is not an Ops entrypoint Home will bind.
      [
        { entry: 'platform-runtime', expected_signals: [] },
        "operation platform-runtime:synthetic_run: run_op needs the entry's own Ops binding (or none yet)",
      ],
      [{ method: 'set_guard' }, 'operation mail-hero:synthetic_run: the guard is the T1 operation shed'],
      [
        { method: 'set_guard', id: 'shed', undo: 'expires', until_max_hours: 37, expected_signals: [] },
        "operation mail-hero:shed: the guard's bound is ops-v1's",
      ],
      [
        { method: 'set_guard', id: 'shed', entry: 'fleet', undo: 'expires', until_max_hours: 36, expected_signals: [] },
        'operation fleet:shed: set_guard needs a guarded ops_v1 entry',
      ],
      // Home's own operations are its own entry's, and an app's run never is.
      [{ method: 'home', expected_signals: [] }, "operation mail-hero:synthetic_run: home needs Home's own entry"],
      [
        { entry: 'home', expected_signals: [] },
        "operation home:synthetic_run: run_op needs the entry's own Ops binding (or none yet)",
      ],
    ];
    for (const [change, problem] of cases)
      expect(problems({ ...r, operations: [...r.operations, { ...base, ...change }] }), problem).toContain(problem);
    expect(problems({ ...r, operations: [...r.operations, base, base] })).toContain(
      'operation mail-hero:synthetic_run: duplicate',
    );
    expect(
      problems({
        ...r,
        operations: [...r.operations, { ...base, entry: 'home', method: 'home', expected_signals: [] }],
      }),
    ).toEqual([]);
    // Only a T2 operation, which waits for the owner's approval, may leave its model spend uncapped.
    const uncapped = { source_requests: null, storage_requests: null, model_microusd: null };
    expect(problems({ ...r, operations: [...r.operations, { ...base, tier: 'T2', cost: uncapped }] })).toEqual([]);
    // The guard both ways: a guarded entry without shed, and shed on an entry the registry does not guard.
    expect(problems({ ...r, operations: r.operations.filter((op) => op.entry !== 'watch') })).toContain(
      'entry watch: a guarded entry declares the operation shed, and only a guarded one',
    );
    expect(
      problems({
        ...r,
        operations: [
          ...r.operations,
          {
            ...base,
            entry: 'fleet',
            id: 'shed',
            method: 'set_guard',
            undo: 'expires',
            until_max_hours: 36,
            expected_signals: [],
          },
        ],
      }),
    ).toContain('entry fleet: a guarded entry declares the operation shed, and only a guarded one');
  });

  it('enforces the per-tick outbound budget', () => {
    const r = copy();
    for (let i = 0; i < 25; i++) {
      r.entries.push({ ...entry(r, 'website'), id: `site-${String(i)}`, order: 10 + i });
    }
    expect(problems(r).some((p) => p.startsWith('budget:'))).toBe(true);
    // Ops entries are calls into other Workers too.
    const w = copy();
    for (let i = 0; i < 10; i++) w.entries.push({ ...entry(w, 'tasks'), id: `ops-${String(i)}`, order: 40 + i });
    expect(problems(w)).toContain(
      `budget: ${String(workerCallsPerTick(w))} Worker calls per tick > ${String(MAX_WORKER_CALLS)}`,
    );
  });
});

it('registers every configured account resource, including bootstrap state', () => {
  // A future namespace awaiting its Worker's first deploy would have no identity on either side.
  for (const kind of ['d1', 'do', 'r2'] as const)
    expect(
      REGISTRY.resources
        .filter((r) => r.kind === kind && r.match !== null)
        .map((r) => r.match)
        .sort(),
    ).toEqual(inventory[kind]);
  expect(REGISTRY.workers.map((w) => w.script).sort()).toEqual(inventory.workers);
});
