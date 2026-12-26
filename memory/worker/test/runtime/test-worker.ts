/** The Worker as it ships; its object lets the tests turn its clock, run the backup now and lose its data. */
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from '../../src/jobs.ts';
import { MemoryState as Shipped } from '../../src/state.ts';

export { default, MemoryUiApi, Ops } from '../../src/index.ts';

export class MemoryState extends Shipped {
  private async wake(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** One more daily backup is owed now. */
  async startBackup(): Promise<void> {
    new ScheduledJob(JOBS['memory-backup'], this.ctx.storage.kv).owe(Date.now());
    await this.wake();
  }

  /** What was confirmed and read is `days` days older. */
  pass(days: number): void {
    const { sql } = this.ctx.storage;
    sql.exec(`UPDATE memories SET confirmed_at = confirmed_at - ?`, days * 86_400_000);
    sql.exec(`UPDATE uses SET day = date(day, ?)`, `${String(-days)} days`);
  }

  dreamRows(id: string) {
    return this.ctx.storage.sql
      .exec('SELECT before_json, after_json, reason, after_revision FROM dream_changes WHERE memory_id=?', id)
      .toArray();
  }

  /** Snapshots from before confirmation times were kept with the content. */
  legacySnapshots(): void {
    this.ctx.storage.sql.exec(
      "UPDATE dream_changes SET before_json=json_remove(before_json, '$.confirmed_at'), after_json=json_remove(after_json, '$.confirmed_at')",
    );
  }

  /** The object is a new account's: its tables are there and empty, and no job has a state. */
  async loseEverything(): Promise<void> {
    const { kv, sql } = this.ctx.storage;
    for (const [key] of [...kv.list()]) kv.delete(key);
    for (const table of ['dream_asks', 'dream_changes', 'dream_runs', 'memory_links', 'memories', 'revisions', 'uses'])
      sql.exec(`DELETE FROM ${table}`);
    sql.exec(`DELETE FROM meta WHERE key != 'schema_version'`);
    await this.wake();
  }

  /** Plants a synthetic schema_version=1 backup (without related/merged_into/memory_links) into R2 and wipes DO. */
  async seedV1BackupAndLose(): Promise<void> {
    const bucket = this.env.BACKUPS;
    if (bucket === undefined) throw new Error('missing BACKUPS');
    const prefix = 'backups/2026-12-01T083700Z/';
    const gzip = async (text: string): Promise<Uint8Array> => {
      const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };
    const sha256 = async (bytes: Uint8Array): Promise<string> => {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    };
    const now = 1_764_578_220_000;
    const v1Cols = [
      'id',
      'revision',
      'summary',
      'topic',
      'kind',
      'detail',
      'cues',
      'quote',
      'first_day',
      'last_day',
      'newsletter',
      'mutes',
      'retired',
      'change',
      'writer',
      'created_at',
      'updated_at',
      'confirmed_at',
    ];
    const row = [
      'legacy-lamp',
      1,
      'Legacy warm light',
      '家里',
      2,
      '',
      '["lamp"]',
      'Warm light',
      '2026-12-01',
      '',
      0,
      '[]',
      0,
      1,
      'owner',
      now,
      now,
      now,
    ];
    const line = `${JSON.stringify(row)}\n`;
    const putPart = async (table: string, key: string[], columns: string[], content: string, rows: number) => {
      const partKey = `${prefix}tables/${table}/000001.ndjson.gz`;
      const gz = await gzip(content);
      await bucket.put(partKey, gz);
      return { name: table, columns, key, rows, parts: [{ key: partKey, rows, sha256: await sha256(gz) }] };
    };
    const manifest = {
      format: 'memory-backup-v1',
      started_at: '2026-12-01T08:37:00Z',
      created_at: '2026-12-01T08:37:01Z',
      schema_version: 1,
      tables: [
        await putPart('memories', ['id'], v1Cols, line, 1),
        await putPart('revisions', ['id', 'revision'], v1Cols, line, 1),
      ],
      excluded: { tables: [], meta_keys: ['schema_version'] },
    };
    await bucket.put(`${prefix}manifest.json`, JSON.stringify(manifest));
    await bucket.put('latest.json', JSON.stringify({ key: prefix, format: 'memory-backup-v1' }));
    await this.loseEverything();
  }

  /** Plants a synthetic schema_version=2 backup (with related/memory_links, no dream tables) into R2 and wipes DO. */
  async seedV2BackupAndLose(): Promise<void> {
    const bucket = this.env.BACKUPS;
    if (bucket === undefined) throw new Error('missing BACKUPS');
    const prefix = 'backups/2026-12-02T083700Z/';
    const gzip = async (text: string): Promise<Uint8Array> => {
      const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };
    const sha256 = async (bytes: Uint8Array): Promise<string> => {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    };
    const now = 1_764_664_620_000;
    const v2Cols = [
      'id',
      'revision',
      'summary',
      'topic',
      'kind',
      'detail',
      'cues',
      'quote',
      'first_day',
      'last_day',
      'newsletter',
      'mutes',
      'retired',
      'change',
      'writer',
      'created_at',
      'updated_at',
      'confirmed_at',
      'related',
      'merged_into',
    ];
    const rowA = [
      'v2-lamp',
      1,
      'V2 warm light',
      '家里',
      2,
      '',
      '["lamp"]',
      'Warm light',
      '2026-12-01',
      '',
      0,
      '[]',
      0,
      1,
      'owner',
      now,
      now,
      now,
      '["v2-switch"]',
      '',
    ];
    const rowB = [
      'v2-switch',
      1,
      'V2 dimmer switch',
      '家里',
      1,
      '',
      '["switch"]',
      '',
      '2026-12-01',
      '',
      0,
      '[]',
      0,
      1,
      'owner',
      now,
      now,
      now,
      '[]',
      '',
    ];
    const memLines = `${JSON.stringify(rowA)}\n${JSON.stringify(rowB)}\n`;
    const linkLines = `${JSON.stringify(['v2-lamp', 'v2-switch'])}\n`;
    const putPart = async (table: string, key: string[], columns: string[], content: string, rows: number) => {
      const partKey = `${prefix}tables/${table}/000001.ndjson.gz`;
      const gz = await gzip(content);
      await bucket.put(partKey, gz);
      return { name: table, columns, key, rows, parts: [{ key: partKey, rows, sha256: await sha256(gz) }] };
    };
    const manifest = {
      format: 'memory-backup-v1',
      started_at: '2026-12-02T08:37:00Z',
      created_at: '2026-12-02T08:37:01Z',
      schema_version: 2,
      tables: [
        await putPart('memories', ['id'], v2Cols, memLines, 2),
        await putPart('revisions', ['id', 'revision'], v2Cols, memLines, 2),
        await putPart('memory_links', ['source_id', 'target_id'], ['source_id', 'target_id'], linkLines, 1),
      ],
      excluded: { tables: [], meta_keys: ['schema_version'] },
    };
    await bucket.put(`${prefix}manifest.json`, JSON.stringify(manifest));
    await bucket.put('latest.json', JSON.stringify({ key: prefix, format: 'memory-backup-v1' }));
    await this.loseEverything();
  }
}
