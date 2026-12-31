/** The server's report as its observer signs and sends it. */
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import type { RunningService } from '@ziyixi/service-test';

const HEALTHY = readFileSync(new URL('../../contracts/fleet-report-v1/fixtures/healthy.json', import.meta.url), 'utf8');
const WRITTEN_AT = '2026-10-03T00:00:00Z';
/** The synthetic key of BUILD.bazel. */
const KEY = 'd'.repeat(64);

/** What a test may still write into. */
export type Draft<T> = T extends readonly (infer E)[]
  ? Draft<E>[]
  : T extends object
    ? { -readonly [K in keyof T]: Draft<T[K]> }
    : T;

/** The report of a server on which all is well, observed at `at`. */
export const healthy = (at = new Date().toISOString()): HostReport =>
  JSON.parse(HEALTHY.replaceAll(WRITTEN_AT, at)) as HostReport;

/** Sends a report signed with `key`. */
export function send(service: RunningService, report: HostReport, key = KEY): Promise<Response> {
  const body = JSON.stringify(report);
  return service.fetch('/api/internal/fleet/v1/receipt', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-fleet-key-id': 'primary',
      'x-fleet-signature': createHmac('sha256', Buffer.from(key, 'hex')).update(body).digest('hex'),
    },
    body,
  });
}

/** The observer of one server: its reports in order, on a clock that runs with the service's. */
export class Observer {
  readonly #service: RunningService;
  #sequence = 0;
  #ahead = 0;

  constructor(service: RunningService) {
    this.#service = service;
  }

  /** Now, as the service sees it. */
  get now(): number {
    return Date.now() + this.#ahead;
  }

  /** The time `minutes` before now. */
  ago(minutes: number): string {
    return new Date(this.now - minutes * 60_000).toISOString();
  }

  async wait(minutes: number): Promise<void> {
    this.#ahead += minutes * 60_000;
    await this.#service.advanceClock(minutes * 60_000);
  }

  /** The next report: a healthy server but for what `change` writes into it. */
  async report(change: (report: Draft<HostReport>) => void = () => undefined): Promise<void> {
    this.#sequence += 1;
    const report = healthy(this.ago(0)) as Draft<HostReport>;
    Object.assign(report, { sequence: this.#sequence, receipt_id: randomUUID() });
    change(report);
    const answer = await send(this.#service, report);
    if (answer.status !== 200) throw new Error(`refused: ${String(answer.status)} ${await answer.text()}`);
  }

  /** The errors in the status Fleet gives for `app` now. */
  async codes(app: string): Promise<string[]> {
    return (await this.#signals(app)).map(({ code }) => code);
  }

  /** The numbers that Fleet gives with the error `code` of `app` now. */
  async metrics(app: string, code: string): Promise<Record<string, number> | undefined> {
    return (await this.#signals(app)).find((signal) => signal.code === code)?.metrics;
  }

  async #signals(app: string): Promise<{ code: string; metrics: Record<string, number> }[]> {
    const target = { binding: 'FLEET', object: 'fleet-v1' };
    const status = await this.#service.call(target, 'status', app, this.now);
    return (status as { signals: { code: string; metrics: Record<string, number> }[] }).signals;
  }
}
