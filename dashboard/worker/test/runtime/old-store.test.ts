/**
 * The first start of today's Worker on the store of a release before the errors' cards (schema 8; src/items/move.ts), in
 * workerd on the file that release left: its inbox gets the cards' columns, the ops rounds' tables and documents go, and
 * every item it had open starts anew, so the next tick decides by its card who has it, and a repair run takes what waited
 * for an approval before. What was set aside stays so, although its signature began with the severity, and the columns
 * only that release used are gone. An old backup's way to the same is in runtime/backup.test.ts. Synthetic rows only.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpsInboxSchema } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type { OpsInbox } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type { ReadFixesResponse } from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { afterEach, expect, it } from 'vitest';
import { RETIRED_ITEM_COLUMNS } from '../../src/items/schema.ts';
import { expectWire } from '../wire-conformance.ts';
import { startFlows, type FlowHarness } from './flows.ts';
import { opsAgentPolicy, stateFile, storeAgentMode } from './harness.ts';
import { HOUR, MIN, quiet, reports, signal, T } from './repairs.ts';

const DAY = 24 * HOUR;
const OPENED = T - 3 * DAY;

/** The inbox and the rounds' tables as that release declared them. */
const OLD_SCHEMA = `
  DROP TABLE ops_items;
  CREATE TABLE ops_items (
    number INTEGER PRIMARY KEY AUTOINCREMENT, app TEXT NOT NULL, code TEXT NOT NULL, object TEXT NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('info','warning','critical')),
    state TEXT NOT NULL CHECK (state IN ('new','in_progress','fixed_pending_verify','closed','harmless','needs_owner','approved_pending_fix','shelved')),
    etag TEXT NOT NULL, signature TEXT NOT NULL, active INTEGER NOT NULL CHECK (active IN (0,1)),
    first_seen INTEGER NOT NULL, opened_at INTEGER NOT NULL, critical_at INTEGER, last_seen INTEGER NOT NULL,
    state_at INTEGER NOT NULL, attempts TEXT NOT NULL, harmless_until INTEGER, shelved_until INTEGER, reason TEXT,
    evidence TEXT NOT NULL CHECK (length(evidence) <= 4096), plan TEXT CHECK (length(plan) <= 16384), approved TEXT,
    owner_note TEXT CHECK (length(owner_note) <= 2048), expects TEXT, linked_to INTEGER, linked_until INTEGER,
    UNIQUE (app, code, object)
  );
  CREATE INDEX ops_items_by_state ON ops_items (state, state_at);
  CREATE INDEX ops_items_active ON ops_items (number) WHERE active = 1;
  CREATE INDEX ops_items_expecting ON ops_items (number) WHERE expects IS NOT NULL;
  CREATE TABLE ops_rounds (
    lease_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, slot INTEGER NOT NULL, started_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT NOT NULL
  );
  CREATE INDEX ops_rounds_by_start ON ops_rounds (started_at);
  CREATE TABLE ops_tokens (
    hash TEXT PRIMARY KEY, item INTEGER NOT NULL, etag TEXT NOT NULL, issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, used_at INTEGER
  );
`;

/** What that release kept of a condition: its severity first. */
const OLD_SIGNATURE = '["warning",null,[],null]';
/**
 * The items of that release: Mail Hero's one waiting for an approval, the self-test's, one the owner set aside and one a
 * round explained.
 */
const OLD_ITEMS: readonly { app?: string; code: string; state: string; plan?: string; shelved_until?: number }[] = [
  { code: 'endpoint_blocked', state: 'approved_pending_fix', plan: '{"id":"p-synthetic"}' },
  { app: 'dashboard', code: 'ops_selftest', state: 'in_progress' },
  { code: 'capacity_85', state: 'shelved', shelved_until: T + 2 * DAY },
  { code: 'backup_stale', state: 'harmless' },
];

/** Leaves the store under `dir` as that release left it. */
async function makeOld(dir: string): Promise<void> {
  const db = new DatabaseSync(await stateFile(dir));
  db.exec(OLD_SCHEMA);
  const item = db.prepare(
    `INSERT INTO ops_items (app, code, object, severity, state, etag, signature, active, first_seen, opened_at, last_seen,
      state_at, attempts, evidence, plan, shelved_until) VALUES (?, ?, '', 'warning', ?, ?, '${OLD_SIGNATURE}', 1, ?, ?, ?, ?, '[]', ?, ?, ?)`,
  );
  OLD_ITEMS.forEach(({ app = 'mail-hero', code, state, plan = null, shelved_until = null }, n) => {
    const evidence = '{"codes":[],"metrics":{},"times":{},"ids":{}}';
    item.run(app, code, state, `i1-${String(n + 1)}`, OPENED, OPENED, T - HOUR, OPENED, evidence, plan, shelved_until);
  });
  db.prepare('INSERT INTO ops_rounds VALUES (?, ?, 0, ?, ?, ?, ?)').run(
    'l-1',
    'x',
    OPENED,
    OPENED + HOUR,
    OPENED,
    'ok',
  );
  db.prepare('INSERT INTO ops_tokens VALUES (?, 1, ?, ?, ?, NULL)').run('x', 'i1-1', OPENED, OPENED + HOUR);
  db.prepare(
    `INSERT INTO attention_occurrences (key, name, source, code, target, signature, etag, dismissed_at, occurrence_seq)
    VALUES ('k', 'n', 'mail-hero', 'backup_stale', '{"view":"home"}', ?, 'a1-1', ?, 1)`,
  ).run(OLD_SIGNATURE, OPENED);
  db.prepare('INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)').run('ops_incidents', '[]', OPENED);
  db.close();
}

const dirs: string[] = [];
let h: FlowHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it('moves the inbox of the release before the cards, and a repair run takes what waited for an approval', async () => {
  const persist = await mkdtemp(join(tmpdir(), 'home-dashboard-old-store-'));
  dirs.push(persist);
  h = await startFlows({ persist, queueProbe: true });
  await h.tick(T - HOUR);
  await h.dispose();
  await makeOld(persist);

  h = await startFlows({
    persist,
    queueProbe: true,
    opsAgent: true,
    policy: await opsAgentPolicy('approved'),
    bindings: { CANARY_ENABLED: 'false', DEV_NOW: new Date(T).toISOString() },
  });
  const home = await h.queue();
  // The first call starts the object on that file: the self-test's item is gone, and nothing waits for an approval.
  expect(
    await home.probeSelect(
      'SELECT number, state, handler, report, openings, shelved_until FROM ops_items ORDER BY number',
    ),
  ).toEqual(
    [
      { number: 1, state: 'new', shelved_until: null },
      { number: 3, state: 'shelved', shelved_until: T + 2 * DAY },
      { number: 4, state: 'harmless', shelved_until: null },
    ].map((row) => ({
      ...row,
      handler: null,
      report: null,
      openings: `[${String(OPENED)}]`,
    })),
  );
  expect(
    await home.probeSelect("SELECT name FROM sqlite_schema WHERE name LIKE 'ops_rounds%' OR name LIKE 'ops_tokens%'"),
  ).toEqual([]);
  const kept = await home.probeSelect("SELECT name FROM pragma_table_info('ops_items')");
  expect(kept.filter(({ name }) => RETIRED_ITEM_COLUMNS.includes(String(name)))).toEqual([]);
  expect(await home.probeDoc('ops_incidents')).toBeNull();
  expect(
    await home.probeSelect(
      "SELECT signature FROM ops_items UNION SELECT signature FROM attention_occurrences WHERE key = 'k'",
    ),
  ).toEqual([{ signature: '[null,[],null]' }]);

  // The app still reports them: the next tick gives the open one to the repair run by its card, the others stay aside.
  await quiet(h, T);
  await reports(h, 'mail-hero', signal('endpoint_blocked'), signal('capacity_85'), signal('backup_stale'));
  await storeAgentMode(home, 'allow_t1', T);
  await h.tick(T + 30 * MIN);
  const page = await h.fetch('/api/v1/opsInbox');
  const inbox = JSON.parse(expectWire(OpsInboxSchema, await page.text())) as OpsInbox;
  expect(inbox).toMatchObject({
    items: [{ name: 'opsItems/M-1', code: 'endpoint_blocked', state: 'new', handler: 'claude' }],
    states: { harmless: 1, new: 1, shelved: 1 },
  });
  await home.probeClock(T + 31 * MIN);
  const { ok } = await h.ops('AGENT', 'readFixes', {});
  expect((ok as ReadFixesResponse).tickets).toMatchObject([
    { why: 'claude', view: { item: { id: 'M-1', state: 'in_progress' } } },
  ]);
});
