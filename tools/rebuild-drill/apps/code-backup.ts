/**
 * The two code repositories, whose daily copy Storage puts into Dropbox beside the apps' (tools/code-backup): made by the
 * real job from two synthetic ones, and rebuilt by the restore.py that lies in the copy.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { expect } from 'vitest';
import type { AppRebuild } from '../src/account.ts';
import type { Cloud } from '../src/cloud.ts';
import { rowText, type Tables } from '../src/state.ts';
import { REPORT_KEYS } from '../src/vps.ts';

const REPOSITORIES = ['todofy', 'private'] as const;
const FILE = Buffer.from('a synthetic release file 合成 \u0000');
/** What GitHub keeps beside git, as its API lists it. */
const RECORDS = {
  pulls: [
    { number: 1, title: '合成改动 🙂', body: 'line one\nline two', state: 'closed', user: { login: 'synthetic' } },
    { number: 2, title: 'An open one', body: null, state: 'open', draft: true, user: { login: 'synthetic' } },
  ],
  issues: [{ number: 3, title: 'A synthetic issue', body: '“quoted”', state: 'open', labels: [{ name: 'area' }] }],
  'issues/comments': [{ id: 7, issue_url: 'https://api.example.com/issues/1', body: '好的', user: { login: 'other' } }],
  'pulls/comments': [{ id: 8, pull_request_url: 'https://api.example.com/pulls/1', path: 'a.txt', line: 1, body: 'x' }],
  labels: [{ name: 'area', color: 'ededed', description: 'synthetic' }],
  milestones: [{ number: 1, title: 'one', state: 'open' }],
} as const;
type List = keyof typeof RECORDS;
/** A list's name in the copy. */
const kept = (list: List): string =>
  ({ 'issues/comments': 'issue_comments', 'pulls/comments': 'review_comments' })[list as string] ?? list;

const run = promisify(execFile);
const environment = {
  PATH: process.env['PATH'] ?? '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  ...Object.fromEntries(['AUTHOR', 'COMMITTER'].map((who) => [`GIT_${who}_NAME`, 'Synthetic'])),
  ...Object.fromEntries(['AUTHOR', 'COMMITTER'].map((who) => [`GIT_${who}_EMAIL`, 'synthetic@example.com'])),
};
const git = async (cwd: string, ...args: string[]): Promise<string> =>
  (await run('git', args, { cwd, env: environment, maxBuffer: 1 << 26 })).stdout.trim();

/** GitHub: bare repositories in a folder, and the API of the public one. */
class GitHub {
  readonly folder: string;
  readonly #server: Server;

  constructor(folder: string) {
    this.folder = folder;
    this.#server = createServer((request, response) => {
      const { pathname } = new URL(request.url ?? '/', 'http://github');
      const body = pathname === '/download/app.zip' ? FILE : JSON.stringify(this.#answer(pathname));
      response.writeHead(200).end(body);
    });
  }

  #answer(path: string): unknown {
    const list = path.replace(/^\/repos\/example\/todofy\/?/u, '');
    if (list === '') return { default_branch: 'main', description: 'synthetic' };
    if (list === 'environments') return { environments: [{ name: 'production' }] };
    if (list !== 'releases') return RECORDS[list as List] ?? [];
    const digest = `sha256:${createHash('sha256').update(FILE).digest('hex')}`;
    const file = {
      name: 'app.zip',
      size: FILE.length,
      digest,
      browser_download_url: 'https://github.example.invalid/download/app.zip',
    };
    return [{ tag_name: 'v1', name: 'One', assets: [file] }];
  }

  get url(): string {
    return `http://127.0.0.1:${String((this.#server.address() as AddressInfo).port)}`;
  }

  repository(name: string): string {
    return join(this.folder, 'example', `${name}.git`);
  }

  async open(): Promise<this> {
    this.#server.listen(0, '127.0.0.1');
    await once(this.#server, 'listening');
    for (const name of REPOSITORIES) {
      await git(tmpdir(), 'init', '-q', '--bare', '-b', 'main', this.repository(name));
      // GitHub makes these itself and lets nobody push one.
      await git(this.repository(name), 'config', 'receive.hideRefs', 'refs/pull');
    }
    return this;
  }

  close(): void {
    this.#server.closeAllConnections();
    this.#server.close();
  }
}

let root = '';
let github: GitHub | undefined;
/** Where restore.py put everything; until then the repositories are GitHub's. */
let restored: string | undefined;
const hub = (): GitHub => {
  if (github === undefined) throw new Error('there is no GitHub');
  return github;
};

async function commit(work: string, name: string, text: string): Promise<void> {
  await writeFile(join(work, name), text);
  await git(work, 'add', name);
  await git(work, 'commit', '-q', '-m', `合成 ${name}`);
}

/** Branches, an orphan one, both kinds of tag, and a pull request with the head and the test merge GitHub makes. */
async function firstWeek(name: string): Promise<string> {
  const work = join(root, 'work', name);
  await mkdir(work, { recursive: true });
  await git(work, 'init', '-q', '-b', 'main');
  await git(work, 'remote', 'add', 'origin', hub().repository(name));
  await commit(work, '中文.txt', `first ${name}\n`);
  await git(work, 'tag', 'light');
  await commit(work, 'large.bin', 'large '.repeat(100_000));
  await git(work, 'tag', '-a', 'v1', '-m', 'synthetic');
  await git(work, 'checkout', '-q', '-b', 'topic/rewritten');
  await commit(work, 'topic.txt', 'one way\n');
  await git(work, 'checkout', '-q', '--orphan', 'published');
  await commit(work, 'bundle.json', '{}\n');
  await git(work, 'checkout', '-q', 'main');
  await git(work, 'push', '-q', 'origin', '--all');
  await git(work, 'push', '-q', 'origin', '--tags');
  for (const ref of ['head', 'merge'])
    await git(hub().repository(name), 'update-ref', `refs/pull/1/${ref}`, 'refs/heads/topic/rewritten');
  return work;
}

/** After the week's full copy: a rewritten branch, a deleted one, a new one. */
async function nextDay(work: string): Promise<void> {
  await git(work, 'checkout', '-q', '-B', 'topic/rewritten', 'main');
  await commit(work, 'topic.txt', 'another way\n');
  await git(work, 'push', '-q', '--force', 'origin', 'topic/rewritten');
  await git(work, 'checkout', '-q', '-b', 'later', 'main');
  await commit(work, 'later.txt', 'later\n');
  await git(work, 'push', '-q', 'origin', 'later', ':published');
}

/** The workflow's step (.github/workflows/code-backup.yml); answers the log's lines. */
async function backUp(account: Cloud, reportKey: string): Promise<Record<string, unknown>[]> {
  const { stdout } = await run(resolve(process.env['CODE_BACKUP'] ?? ''), {
    env: {
      ...environment,
      CODE_BACKUP_MODE: 'upload',
      DRILL_TIME: new Date(account.now).toISOString(),
      CODE_BACKUP_PRIVATE_URL: `file://${hub().repository('private')}`,
      CODE_BACKUP_WORK: join(root, 'runner'),
      FLEET_REPORT_HMAC_KEY: reportKey,
      GITHUB_API_URL: hub().url,
      GITHUB_REPOSITORY: 'example/todofy',
      GITHUB_SERVER_URL: `file://${hub().folder}`,
      GITHUB_TOKEN: 'synthetic-token',
      STORAGE_ORIGIN: account.origin,
    },
  }).catch(({ stdout: log }: { stdout: string }) => {
    throw new Error(`the code backup failed: ${log}`);
  });
  return stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
const modes = (log: readonly Record<string, unknown>[]): unknown[] =>
  log.filter(({ event }) => event === 'repository').map(({ mode }) => mode);

/** Every ref of a repository, and every object the refs lead to. */
async function gitTables(name: string, path: string, tables: Tables): Promise<void> {
  const refs = (await git(path, 'for-each-ref', '--format=%(objectname) %(refname)')).split('\n');
  const merges = refs.filter((ref) => ref.endsWith('/merge'));
  if (merges.length > 0) tables.set(`${name} test merges`, merges);
  tables.set(
    `${name} refs`,
    refs.filter((ref) => !ref.endsWith('/merge')),
  );
  tables.set(`${name} HEAD`, [await git(path, 'symbolic-ref', 'HEAD')]);
  tables.set(`${name} objects`, (await git(path, 'rev-list', '--objects', '--all')).split('\n'));
}

/** What a person needs again of a record; the copy keeps more. */
const record = ({ title, body, name, number, id }: Record<string, unknown>): string =>
  rowText({ title, body, name, number, id });

async function tables(): Promise<Tables> {
  const found: Tables = new Map();
  for (const name of REPOSITORIES)
    await gitTables(name, restored === undefined ? hub().repository(name) : join(restored, `${name}.git`), found);
  const document =
    restored === undefined
      ? undefined
      : (JSON.parse(gunzipSync(await readFile(join(restored, 'todofy.github.json.gz'))).toString()) as Record<
          string,
          Record<string, unknown>[]
        >);
  for (const [list, records] of Object.entries(RECORDS) as [List, readonly Record<string, unknown>[]][])
    found.set(`todofy ${list}`, (document === undefined ? records : (document[kept(list)] ?? [])).map(record));
  if (document === undefined) found.set('private pulls', RECORDS.pulls.map(record));
  const files = restored === undefined ? { 'app.zip': FILE } : await released(restored);
  found.set(
    'releases/v1/',
    Object.entries(files).map(([name, bytes]) => rowText({ name, bytes })),
  );
  return found;
}

async function released(folder: string): Promise<Record<string, Uint8Array>> {
  const release = join(folder, 'releases/todofy/v1');
  const names = await readdir(release);
  return Object.fromEntries(
    await Promise.all(names.map(async (name) => [name, await readFile(join(release, name))] as const)),
  );
}

export const codeBackup: AppRebuild = {
  name: 'code-backup',
  namespace: 'code-copies',
  async fill(account) {
    root = await mkdtemp(join(tmpdir(), 'code-'));
    github = await new GitHub(join(root, 'github')).open();
    const work = await Promise.all(REPOSITORIES.map(firstWeek));
    expect(modes(await backUp(account, REPORT_KEYS.old))).toEqual(['full', 'full']);
    await Promise.all(work.map(nextDay));
    await account.advance(1000);
    expect(modes(await backUp(account, REPORT_KEYS.old))).toEqual(['incremental', 'incremental']);
  },
  newest(keys) {
    const manifest = keys
      .filter((key) => /^backups\/\d{4}-\d{2}\/[^/]+\/manifest\.json$/u.test(key))
      .sort()
      .at(-1);
    if (manifest === undefined) return undefined;
    const stamp = manifest.split('/')[2] ?? '';
    const time = Date.parse(stamp.replace(/^(\d{4}-\d{2}-\d{2}T\d{2})(\d{2})(\d{2})Z$/u, '$1:$2:$3Z'));
    return { backup: `${dirname(manifest)}/`, time };
  },
  tables,
  /** README.md, "Restore": the folder from Dropbox, then the newest run's own script. */
  async restore(_account, backup, copies) {
    root = await mkdtemp(join(tmpdir(), 'code-'));
    const download = join(root, 'download');
    for (const [key, bytes] of copies) {
      await mkdir(dirname(join(download, key)), { recursive: true });
      await writeFile(join(download, key), bytes);
    }
    const target = join(root, 'restored');
    await run('python3', [join(download, backup, 'restore.py'), download, `${backup}manifest.json`, target], {
      env: environment,
    });
    restored = target;
  },
  restored: () => Promise.resolve(restored !== undefined),
  /** A new GitHub gets both, and work and the daily copy go on there. */
  async works(account) {
    github = await new GitHub(join(root, 'new-github')).open();
    for (const name of REPOSITORIES) {
      const mirror = join(restored ?? '', `${name}.git`);
      await git(mirror, 'push', '-q', hub().repository(name), 'refs/heads/*:refs/heads/*', 'refs/tags/*:refs/tags/*');
      const pushed = ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags'];
      expect(await git(hub().repository(name), ...pushed)).toBe(await git(mirror, ...pushed));
    }
    const clone = join(root, 'clone');
    await git(root, 'clone', '-q', hub().repository('todofy'), clone);
    expect(await readFile(join(clone, '中文.txt'), 'utf8')).toBe('first todofy\n');
    await commit(clone, 'new.txt', 'written after the rebuild\n');
    await git(clone, 'push', '-q', 'origin', 'main');
    const log = await backUp(account, REPORT_KEYS.fresh);
    expect(modes(log)).toEqual(['incremental', 'incremental']);
    expect(log.at(-1)).toMatchObject({ event: 'done', repositories: 2, assets: 1, assets_uploaded: 0 });
  },
  lost: {
    'todofy test merges': "GitHub's own test merge of an open pull request, which it makes again from the head",
    'private test merges': "GitHub's own test merge of an open pull request, which it makes again from the head",
    'private pulls':
      "the private repository's pull requests and comments: the job reads it with a key that sees only git; its commits and their messages are all back",
  },
  async end() {
    github?.close();
    github = undefined;
    if (root !== '') await rm(root, { recursive: true, force: true });
    root = '';
  },
};
