/**
 * OpsAgentApi (docs/design.md §16): the ops agent's and the owner's tools of dashboard.ops.v1
 * (proto/dashboard/ops/v1/ops_agent.proto) over a service binding. Only Personal MCP binds it, once per connection,
 * with the props `{ role: "agent" }` (`/ops`) and `{ role: "owner" }` (`/ops-owner`): the role comes only from those
 * props, never from a call, and a binding without exactly one of them is refused (`connection_not_allowed`), as is a
 * method its role does not have. A call's input is read strictly with its schema (`invalid_input` otherwise) and goes
 * to HomeState, which answers it through the guardrails (ops-calls.ts). No owner HTTP route reaches it.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import {
  CheckinRequestSchema,
  CommandRequestSchema,
  DecideRequestSchema,
  ReadBriefRequestSchema,
  ReadFixesRequestSchema,
  ReadItemRequestSchema,
  ReadItemsRequestSchema,
  ReadOverviewRequestSchema,
  ReportFixRequestSchema,
  ResetSelftestRequestSchema,
  RunItemOpRequestSchema,
  WriteItemRequestSchema,
} from '@ziyixi/proto/dashboard/ops/v1/ops_agent_pb';
import type { DescMessage } from '@ziyixi/proto/protobuf';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import type { Env } from './env.ts';
import { ROLE_METHODS, type OpsMethod, type OpsRole } from './ops-calls.ts';
import { HOME_OBJECT } from './state.ts';

/** What a binding of OpsAgentApi carries: its connection's role. */
export interface OpsAgentProps {
  readonly role?: unknown;
}

const REQUESTS: Readonly<Record<OpsMethod, DescMessage>> = {
  checkin: CheckinRequestSchema,
  readOverview: ReadOverviewRequestSchema,
  readItems: ReadItemsRequestSchema,
  readItem: ReadItemRequestSchema,
  runItemOp: RunItemOpRequestSchema,
  writeItem: WriteItemRequestSchema,
  readFixes: ReadFixesRequestSchema,
  reportFix: ReportFixRequestSchema,
  readBrief: ReadBriefRequestSchema,
  decide: DecideRequestSchema,
  command: CommandRequestSchema,
  resetSelftest: ResetSelftestRequestSchema,
};

/** `input` read strictly with its request schema and written back: only the fields and values the schema allows. */
function checked(schema: DescMessage, input: unknown): unknown {
  try {
    return toWire(schema, fromWire(schema, input, { strict: true }).message);
  } catch {
    throw new Error('invalid_input');
  }
}

export class OpsAgentApi extends WorkerEntrypoint<Env, OpsAgentProps> implements W.OpsAgentService {
  /** The binding's role: exactly `agent` or `owner`, from its props only. */
  private role(method: OpsMethod): OpsRole {
    const role: unknown = (this.ctx.props as OpsAgentProps | undefined)?.role;
    if ((role !== 'agent' && role !== 'owner') || !ROLE_METHODS[role].includes(method))
      throw new Error('connection_not_allowed');
    return role;
  }

  private async call<T>(method: OpsMethod, input: unknown): Promise<T> {
    const role = this.role(method);
    const request = checked(REQUESTS[method], input);
    const stub = this.env.HOME.get(this.env.HOME.idFromName(HOME_OBJECT));
    return JSON.parse(await stub.opsCall(role, method, request)) as T;
  }

  checkin(input: W.CheckinRequest): Promise<W.CheckinResponse> {
    return this.call('checkin', input);
  }
  readOverview(input: W.ReadOverviewRequest): Promise<W.ReadOverviewResponse> {
    return this.call('readOverview', input);
  }
  readItems(input: W.ReadItemsRequest): Promise<W.ReadItemsResponse> {
    return this.call('readItems', input);
  }
  readItem(input: W.ReadItemRequest): Promise<W.ReadItemResponse> {
    return this.call('readItem', input);
  }
  runItemOp(input: W.RunItemOpRequest): Promise<W.RunItemOpResponse> {
    return this.call('runItemOp', input);
  }
  writeItem(input: W.WriteItemRequest): Promise<W.WriteItemResponse> {
    return this.call('writeItem', input);
  }
  readFixes(input: W.ReadFixesRequest): Promise<W.ReadFixesResponse> {
    return this.call('readFixes', input);
  }
  reportFix(input: W.ReportFixRequest): Promise<W.ReportFixResponse> {
    return this.call('reportFix', input);
  }
  readBrief(input: W.ReadBriefRequest): Promise<W.ReadBriefResponse> {
    return this.call('readBrief', input);
  }
  decide(input: W.DecideRequest): Promise<W.DecideResponse> {
    return this.call('decide', input);
  }
  command(input: W.CommandRequest): Promise<W.CommandResponse> {
    return this.call('command', input);
  }
  resetSelftest(input: W.ResetSelftestRequest): Promise<W.ResetSelftestResponse> {
    return this.call('resetSelftest', input);
  }
}
