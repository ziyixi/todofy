/**
 * OpsReportApi (docs/design.md §16): the narrow entrypoint a private app reports to (dashboard.ops.v1 OpsReportService,
 * proto/dashboard/ops/v1/ops_agent.proto), so that Home binds no private Worker and no public configuration names one.
 * Only that app's own private configuration binds it, with the props `{ app: "<name>" }`: the app's identity comes
 * only from those props and must be one of the ops policy's reserved apps (`connection_not_allowed` otherwise, for a
 * binding without a valid name too). The report is codes and numbers only (its tasks, quality findings, backup lag and
 * headline numbers), read strictly (`invalid_input`); the answer is the operations waiting for that app.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { ReportRequestSchema } from '@ziyixi/proto/dashboard/ops/v1/ops_agent_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { Env } from './env.ts';
import { isSource } from './items/schema.ts';
import { HOME_OBJECT } from './state.ts';

/** What a binding of OpsReportApi carries: the reporting app's name. */
export interface OpsReportProps {
  readonly app?: unknown;
}

export class OpsReportApi extends WorkerEntrypoint<Env, OpsReportProps> implements W.OpsReportService {
  async report(input: W.ReportRequest): Promise<W.ReportResponse> {
    const app: unknown = (this.ctx.props as OpsReportProps | undefined)?.app;
    if (!isSource(app)) throw new Error('connection_not_allowed');
    let request: W.ReportRequest;
    try {
      request = toWire(ReportRequestSchema, fromWire(ReportRequestSchema, input, { strict: true }).message);
    } catch {
      throw new Error('invalid_input');
    }
    const stub = this.env.HOME.get(this.env.HOME.idFromName(HOME_OBJECT));
    return JSON.parse(await stub.opsReport(app, request)) as W.ReportResponse;
  }
}
