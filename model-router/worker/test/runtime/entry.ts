import worker, { Inference, RouterEngine, Ops } from '../../src/index.ts';
import type { DrillTable } from '../../src/drill.ts';
import { Store } from '../../src/store.ts';
import type { Env } from '../../src/types.ts';
import type { Upkeep, UpkeepReport } from '../../src/upkeep.ts';

export { Inference, RouterEngine, Ops };

/** What a drill of the newest backup found: its codes, and whether its table is gone. */
export interface DrillAnswer {
  readonly code: string | null | undefined;
  readonly verification: unknown;
  readonly tables: number;
}
/** The object's own parts, which only its Alarm reaches outside the tests. */
interface Reach {
  readonly ctx: DurableObjectState;
  readonly upkeep: Pick<Upkeep, 'due' | 'step' | 'report'> & { readonly scratch: DrillTable };
}
interface TestableRouterEngine {
  testRun(from: number, until: number): Promise<UpkeepReport>;
  testDrill(): Promise<DrillAnswer>;
  testKeep(amounts: Record<string, number>): Promise<void>;
}
const testable: ThisType<Reach> & TestableRouterEngine = {
  /** The object's jobs as its Alarm would run them between two times, at once: every step at the time it is due. */
  async testRun(from, until) {
    let now = from;
    for (let step = 0; step < 500; step += 1) {
      await this.upkeep.step(now);
      const due = this.upkeep.due(now);
      if (due > until) {
        await this.ctx.storage.deleteAlarm();
        return this.upkeep.report(now);
      }
      now = Math.max(now, due);
    }
    throw new Error('synthetic_run_did_not_end');
  },
  /** A drill of the newest backup, step after step, beside the record of the declared ones. */
  async testDrill() {
    const { scratch } = this.upkeep;
    const refused = await scratch.drillStart();
    while (refused === null && scratch.due() < Infinity) await scratch.step(scratch.due());
    const state = await scratch.drillState();
    const tables = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE name = 'drill_requests'")
      .one().n;
    return { code: refused ?? state?.error_code, verification: state?.verification, tables };
  },
  /** Keeps amounts in the object's storage under their keys. */
  async testKeep(amounts) {
    await this.ctx.storage.put(amounts);
  },
};
Object.assign(RouterEngine.prototype, testable);

type Body = { from: number; until: number; ms: number } & Record<string, number>;
const hooks: Record<string, (env: Env, body: Body) => Promise<unknown>> = {
  run: (env, { from, until }) => engine(env).testRun(from, until),
  drill: (env) => engine(env).testDrill(),
  keep: (env, amounts) => engine(env).testKeep(amounts),
  cleanup: (env) => new Store(env).cleanup(),
  'advance-clock': (_env, { ms }) => {
    const now = Date.now.bind(Date);
    Date.now = () => now() + ms;
    return Promise.resolve();
  },
};
const engine = (env: Env) =>
  env.ENGINE.get(env.ENGINE.idFromName('router-v1')) as unknown as DurableObjectStub & TestableRouterEngine;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const [, name] = /^\/__test\/([a-z-]+)$/.exec(new URL(request.url).pathname) ?? [];
    const hook = name === undefined ? undefined : hooks[name];
    if (!hook) return worker.fetch(request, env);
    const answer = await hook(env, request.body ? await request.json() : { from: 0, until: 0, ms: 0 });
    return answer === undefined ? new Response(null, { status: 204 }) : Response.json(answer);
  },
};
