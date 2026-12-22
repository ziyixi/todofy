import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { Dropbox } from '../src/dropbox.ts';
import type { Env } from '../src/env.ts';
import type { OwnerContext, OwnerDropbox } from '../src/owner.ts';
import { FIXED_NAMESPACES } from '../src/fixed-clients.ts';
import { Quota } from '../src/quota.ts';
import { beginScan } from '../src/scan.ts';
import { Store, type ClientRow, type Connection } from '../src/store.ts';
import { WriteDays } from '../src/write-days.ts';

export const TEST_ENV: Omit<Env, 'STORAGE' | 'ASSETS'> = {
  PUBLIC_HOST: 'storage.example.test',
  ACCESS_ISSUER: 'https://synthetic.cloudflareaccess.com',
  ACCESS_AUDIENCE: 'a'.repeat(64),
  ACCESS_OWNER: 'owner@example.test',
};

/** Run the production SQL against SQLite; only the Workers cursor API is adapted. */
export function sqliteStore(database = new DatabaseSync(':memory:')): {
  readonly store: Store;
  readonly database: DatabaseSync;
  readonly quota: Quota;
} {
  const sql = {
    exec(query: string, ...bindings: SQLInputValue[]) {
      const statement = database.prepare(query);
      const rows = statement.columns().length === 0 ? (statement.run(...bindings), []) : statement.all(...bindings);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error('expected one synthetic SQLite row');
          return rows[0];
        },
      };
    },
  } as unknown as SqlStorage;
  const store = new Store(sql);
  return { database, store, quota: new Quota(sql, store) };
}

/** The owner context's quota, cleanup, scan start and backup parts for a unit test: no batch, no bucket, no restore. */
export function ownerParts(
  store: Store,
  quota = new Quota(sqliteSql(store), store),
): Pick<OwnerContext, 'quota' | 'writes' | 'copies' | 'cleanup' | 'beginScan' | 'backup' | 'restoreBackup'> {
  return {
    quota,
    writes: new WriteDays(sqliteSql(store), store, FIXED_NAMESPACES),
    copies: () => [],
    cleanup: { batches: () => [] },
    beginScan: () =>
      Promise.resolve(
        beginScan(store, (scan) => {
          quota.scanStarted(scan.id);
        }).scan,
      ),
    backup: { storage: { kv: { get: () => undefined } } as never, bucket: undefined },
    restoreBackup: () => Promise.resolve({ ok: false, code: 'backup_not_found' }),
  };
}

/** The owner API's provider for a test that never reaches it: every call rejects. */
export function unreachedDropbox(): OwnerDropbox {
  const unreached = () => Promise.reject(new Error('this synthetic owner test does not reach Dropbox'));
  return { space: unreached, connect: unreached, disconnect: unreached };
}

/** The SQL a store of sqliteStore runs on (Store keeps it private). */
export function sqliteSql(store: Store): SqlStorage {
  return (store as unknown as { readonly sql: SqlStorage }).sql;
}

export function setupConnected(
  store?: Store,
  overrides: Partial<Connection> = {},
): { readonly connection: Connection; readonly provider: Dropbox } {
  const connection: Connection = {
    appKey: 'syntheticappkey',
    refreshToken: 'synthetic-private-refresh',
    generation: 'synthetic',
    ...overrides,
  };
  if (store !== undefined) store.set('connection', connection);
  const provider = new Dropbox(
    {
      get: (key) => store?.get(key) ?? null,
      set: (key, value) => {
        store?.set(key, value);
      },
      delete: (key) => {
        store?.delete(key);
      },
      connection: () => (store === undefined ? connection : store.connection()),
    },
    {},
  );
  return { connection, provider };
}

export function seedNamespaceAndKey(overrides: Partial<ClientRow> = {}, store?: Store): ClientRow {
  const id = overrides.id ?? 'synthetic';
  const row: ClientRow = {
    id,
    label: 'Synthetic',
    namespace: 'synthetic',
    access: 2,
    token_sha256: id === 'synthetic' ? 'a'.repeat(64) : id.replaceAll('-', '').padEnd(64, 'a').slice(0, 64),
    create_time: 0,
    revoked: 0,
    last_use_time: 0,
    update_keys: '[]',
    ...overrides,
  };
  if (store !== undefined) store.addClient(row);
  return row;
}
