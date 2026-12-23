/**
 * A VPS service as the test sees it: its real production program, started in an empty data directory with a clean
 * environment, reached over the loopback, killed and started again on the same data.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** How the program is started (`vps_service` in defs.bzl writes it). */
export interface ProcessLaunch {
  readonly binary: string;
  readonly args: readonly string[];
  /** Each listener's name and the variable that carries its port; the first is the one `fetch` uses. */
  readonly ports: readonly (readonly [name: string, variable: string])[];
  /** The variable naming the data directory; none for a service without state. */
  readonly data_dir?: string;
  readonly health: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface StartOptions {
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Shortens the service's limits by this factor, all but their first second: at 0.01 a deadline of 25 s ends after
   * 1.24 s. In a Worker no limit ends early while a call is under way that the test means to answer (../shim/shim.js).
   */
  readonly timeScale?: number;
  /** The largest file the program may write: a full disk, as far as it can tell. */
  readonly maxFileBytes?: number;
  /** A Worker's public address (`https://news.example.com`) for every request, for one that answers no other. */
  readonly host?: string;
}

/** A finished one-shot command of the program. */
export interface Finished {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
}

/** Insists that a command succeeded, and shows what it wrote when it did not. */
export function succeeded(finished: Finished): Finished {
  if (finished.code === 0) return finished;
  throw new Error(`the command ended with ${String(finished.code ?? finished.signal)}: ${finished.output.trim()}`);
}

/** Ports no test may have: 10080 is the one below that `fetch` never connects to (the fetch standard's "bad port"). */
const taken = new Set([10_080]);

/**
 * A port no other test of this process holds, below the range the kernel hands out by itself (from 32768): there a mock
 * or an outgoing connection could take it before the program listens.
 */
async function freePort(): Promise<number> {
  for (;;) {
    const port = randomInt(10_000, 32_000);
    if (taken.has(port)) continue;
    taken.add(port);
    const server = createServer();
    const free = await new Promise<boolean>((resolve) => {
      server.once('error', () => {
        resolve(false);
      });
      server.listen(port, '127.0.0.1', () => {
        server.close(() => {
          resolve(true);
        });
      });
    });
    if (free) return port;
  }
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export class ProcessService {
  readonly #launch: ProcessLaunch;
  readonly #env: Readonly<Record<string, string>>;
  readonly #ports = new Map<string, number>();
  readonly #children = new Set<ChildProcess>();
  #options: StartOptions = {};
  #main: { child: ChildProcess; output: string[]; ended: Promise<Finished> } | undefined;
  dataDir = '';

  constructor(launch: ProcessLaunch, env: Readonly<Record<string, string>>) {
    this.#launch = launch;
    this.#env = env;
  }

  async start(options: StartOptions = {}): Promise<void> {
    this.#options = options;
    if (this.dataDir === '') this.dataDir = await mkdtemp(join(tmpdir(), 'service-'));
    for (const [name] of this.#launch.ports) this.#ports.set(name, await freePort());
    const run = this.#spawn(this.#launch.args, options);
    this.#main = run;
    let over: Finished | undefined;
    void run.ended.then((finished) => {
      over = finished;
    });
    const end = performance.now() + 20_000;
    for (;;) {
      if (over !== undefined) throw new Error(`the service ended before it was healthy: ${JSON.stringify(over)}`);
      const response = await fetch(this.url(this.#launch.health)).catch(() => undefined);
      await response?.body?.cancel();
      if (response?.ok === true) return;
      if (performance.now() > end)
        throw new Error(
          `the service is not healthy after 20 s at ${this.url(this.#launch.health)}: ${run.output.join('')}`,
        );
      await pause(10);
    }
  }

  /** The address of a path on a listener (the first one by default). */
  url(path: string, listener = this.#launch.ports[0]?.[0] ?? ''): string {
    const port = this.#ports.get(listener);
    if (port === undefined) throw new Error(`the service has no listener ${listener}`);
    return `http://127.0.0.1:${String(port)}${path}`;
  }

  get alive(): boolean {
    return this.#main !== undefined && this.#children.has(this.#main.child);
  }

  /** What the program wrote to stdout and stderr since it last started. */
  get output(): string {
    return this.#main?.output.join('') ?? '';
  }

  /** SIGTERM, as a release sends it; answers how it ended and how long that took. */
  async stop(): Promise<Finished & { readonly tookMs: number }> {
    if (this.#main === undefined) throw new Error('the service is not running');
    const at = performance.now();
    this.#main.child.kill('SIGTERM');
    const finished = await this.#main.ended;
    return { ...finished, tookMs: performance.now() - at };
  }

  /** Starts the program again on the same data (after `kill`, `stop` or a crash). */
  async restart(options: StartOptions = this.#options): Promise<void> {
    await this.kill();
    await this.start(options);
  }

  /** Runs the program once with other arguments on the same data and environment: a CronJob's command. */
  run(args: readonly string[], options: StartOptions = this.#options): Promise<Finished> {
    return this.#spawn(args, options).ended;
  }

  /** Kills every process of the program, one-shot commands too: what a node that loses its power does. */
  async kill(): Promise<void> {
    const ended = [...this.#children].map(
      (child) =>
        new Promise((resolve) => {
          child.once('close', resolve);
        }),
    );
    for (const child of this.#children) child.kill('SIGKILL');
    await Promise.all(ended);
  }

  async dispose(): Promise<void> {
    await this.kill();
    if (this.dataDir !== '') await rm(this.dataDir, { recursive: true, force: true });
  }

  #spawn(args: readonly string[], options: StartOptions) {
    const { binary, ports, data_dir: dataDir, env } = this.#launch;
    const variables: Record<string, string> = { ...env, ...this.#env, ...options.env };
    if (options.timeScale !== undefined) variables['SERVICE_TIME_SCALE'] = String(options.timeScale);
    for (const [name, variable] of ports) variables[variable] = String(this.#ports.get(name) ?? 0);
    if (dataDir !== undefined) variables[dataDir] = this.dataDir;
    const limited = options.maxFileBytes !== undefined;
    // macOS /bin/sh counts 1 KiB blocks. Use the system zsh in POSIX mode for the same 512-byte units as Linux.
    const darwin = process.platform === 'darwin';
    const shell = darwin ? '/bin/zsh' : '/bin/sh';
    const flags = darwin ? ['-f', '-o', 'POSIX_BUILTINS'] : [];
    const blocks = String(Math.ceil((options.maxFileBytes ?? 0) / 512));
    const child = limited
      ? spawn(shell, [...flags, '-c', `ulimit -f ${blocks} && exec "$0" "$@"`, binary, ...args], { env: variables })
      : spawn(binary, args, { env: variables });
    const output: string[] = [];
    for (const stream of [child.stdout, child.stderr])
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        output.push(chunk);
      });
    this.#children.add(child);
    const ended = new Promise<Finished>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        this.#children.delete(child);
        resolve({ code, signal, output: output.join('') });
      });
    });
    return { child, output, ended };
  }
}
