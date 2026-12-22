/** TEMPORARY: today's owner tool as SQL, into the release's own database. */
import { gunzipSync } from 'node:zlib';
import type { Cloud } from '../src/cloud.ts';

interface Table {
  name: string;
  columns: string[];
  rows: number;
  parts: { key: string }[];
}

export async function documented(
  account: Cloud,
  worker: string,
  backup: string,
  sectionOf: (manifest: Record<string, unknown>) => unknown,
  binding = 'BACKUPS',
): Promise<void> {
  const bucket = await account.bucket(worker, binding);
  const latest = await (await bucket.get('latest.json'))?.text();
  console.log(worker, 'pulled', backup, 'latest.json names', latest);
  const manifest = JSON.parse(await (await bucket.get(`${backup}manifest.json`))!.text()) as Record<string, unknown>;
  const { tables } = sectionOf(manifest) as { tables: Table[] };
  for (const { name, columns, parts, rows } of tables) {
    const before = await account.sql(worker, `SELECT count(*) AS n FROM ${name}`);
    let done = 0;
    let failed = '';
    for (const { key } of parts) {
      const bytes = new Uint8Array(await (await bucket.get(key))!.arrayBuffer());
      for (const line of gunzipSync(bytes).toString('utf8').split('\n').filter(Boolean)) {
        const values = JSON.parse(line) as unknown[];
        try {
          await account.sql(
            worker,
            `INSERT INTO ${name} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
            ...values,
          );
          done++;
        } catch (error) {
          failed = String(error).slice(0, 200);
        }
      }
    }
    console.log(worker, name, 'had', before[0]?.['n'], 'backup', rows, 'loaded', done, failed);
  }
}
