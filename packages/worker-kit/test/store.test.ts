/** MeteredStore over Node's own SQLite in memory (a synthetic schema of the two tables it reads and writes). */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MeteredStore, type MeteredStoreOptions, type SqlValue } from '../src/store.ts';

const DAY = 86_400_000;

/** SqlStorage's `exec` over node:sqlite: a query's rows read are the rows it returned, a write's are none. */
function memory(requestColumns: string): SqlStorage {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec(`CREATE TABLE requests (request_id TEXT PRIMARY KEY, resource TEXT NOT NULL, ${requestColumns})`);
  const exec = (query: string, ...params: SqlValue[]) => {
    const statement = db.prepare(query);
    const bound = params as SQLInputValue[];
    const returns = statement.columns().length > 0;
    const found = returns ? statement.all(...bound).map((row) => ({ ...row })) : [];
    const changed = returns ? 0 : Number(statement.run(...bound).changes);
    return { toArray: () => found, rowsRead: found.length, rowsWritten: changed };
  };
  return { exec } as unknown as SqlStorage;
}

const PLAIN = 'rpc TEXT NOT NULL, response TEXT NOT NULL, at INTEGER NOT NULL';
const RENAMED = 'method TEXT NOT NULL, answer TEXT NOT NULL, time_ms INTEGER NOT NULL';

function store(options: Partial<MeteredStoreOptions> = {}, columns = PLAIN): MeteredStore {
  return new MeteredStore(memory(columns), { requestTtlMs: DAY, ...options });
}

describe('MeteredStore', () => {
  it('meters every statement until the meter is taken', () => {
    const s = store();
    s.setMeta('a', '1');
    s.setMeta('b', '2');
    expect(s.getMeta('a')).toBe('1');
    expect(s.count(`SELECT count(*) AS n FROM meta`)).toBe(2);
    expect(s.takeMeter()).toEqual({ read: 2, written: 2 });
    expect(s.takeMeter()).toEqual({ read: 0, written: 0 });
    s.addMeter({ read: 5, written: 1 });
    expect(s.all(`SELECT key FROM meta ORDER BY key`)).toEqual([{ key: 'a' }, { key: 'b' }]);
    expect(s.takeMeter()).toEqual({ read: 7, written: 1 });
  });

  it('lets a subclass count every statement too', () => {
    class Charged extends MeteredStore {
      charged = { read: 0, written: 0 };
      protected override counted(read: number, written: number): void {
        super.counted(read, written);
        this.charged.read += read;
        this.charged.written += written;
      }
    }
    const s = new Charged(memory(PLAIN), { requestTtlMs: DAY });
    s.setMeta('k', 'v');
    s.getMeta('k');
    expect(s.charged).toEqual({ read: 1, written: 1 });
    expect(s.takeMeter()).toEqual(s.charged);
  });

  it('writes whole rows, and runs the statements of a version of the schema once', () => {
    class Shelf extends MeteredStore {
      open(versions: readonly string[][]) {
        this.upgradeSchema(versions);
      }
      put(id: string, note: string | null) {
        this.putRow('books', { id, note });
      }
    }
    const sql = memory(PLAIN);
    const first = [`CREATE TABLE books (id TEXT PRIMARY KEY)`];
    const second = [`ALTER TABLE books ADD COLUMN note TEXT`, `INSERT INTO books VALUES ('a', 'old')`];
    const open = (...versions: string[][]) => {
      const s = new Shelf(sql, { requestTtlMs: DAY });
      s.open(versions);
      return [s, s.getMeta('schema_version')] as const;
    };
    expect(open(first)[1]).toBe('1');
    expect(() => open(first, ["INSERT INTO absent VALUES ('x')"])).toThrow();
    expect(open(first)[1]).toBe('1');
    expect(open(first, second)[1]).toBe('2');
    // A release that was taken back finds a newer schema than its own, and leaves it.
    expect(open(first)[1]).toBe('2');
    const [s] = open(first, second);
    s.put('a', 'new');
    s.put('b', null);
    expect(s.all(`SELECT * FROM books ORDER BY id`)).toEqual([
      { id: 'a', note: 'new' },
      { id: 'b', note: null },
    ]);
  });

  it('keeps meta values until deleted', () => {
    const s = store();
    expect(s.getMeta('missing')).toBeNull();
    s.setMeta('k', 'one');
    s.setMeta('k', 'two');
    expect(s.getMeta('k')).toBe('two');
    expect(s.run(`DELETE FROM meta WHERE key = ?`, 'nothing')).toBe(0);
    s.deleteMeta('k', 'missing');
    expect(s.getMeta('k')).toBeNull();
    expect(s.one(`SELECT value FROM meta`)).toBeUndefined();
  });

  it('keeps the newest error codes first, each once, at most errorsKept', () => {
    const s = store({ errorsKept: 3 });
    expect(s.errors()).toEqual([]);
    for (const code of ['A', 'B', 'C', 'A', 'D']) s.pushError(code);
    expect(s.errors()).toEqual(['D', 'A', 'C']);
    s.setMeta('recent_errors', '{not json');
    expect(s.errors()).toEqual([]);
    s.setMeta('recent_errors', '["X", 7, "Y"]');
    expect(s.errors()).toEqual(['X', 'Y']);
    const defaults = store();
    for (let i = 0; i < 10; i += 1) defaults.pushError(`E${String(i)}`);
    expect(defaults.errors()).toHaveLength(8);
  });

  it('answers a request ID again for requestTtlMs, under either column naming', () => {
    const named = { rpc: 'method', response: 'answer', at: 'time_ms' };
    for (const s of [store(), store({ requestColumns: named }, RENAMED)]) {
      s.putRequest('r1', 'UpdateThing', 'things/a', '{"a":1}', 1_000);
      expect(s.request('r1', 1_000 + DAY - 1)).toEqual({
        rpc: 'UpdateThing',
        resource: 'things/a',
        response: '{"a":1}',
      });
      expect(s.request('r1', 1_000 + DAY)).toBeUndefined();
      expect(s.request('r2', 1_000)).toBeUndefined();
      s.putRequest('r1', 'DeleteThing', 'things/a', '{}', 2_000);
      expect(s.request('r1', 2_000)?.rpc).toBe('DeleteThing');
    }
  });
});
