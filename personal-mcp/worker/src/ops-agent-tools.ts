/**
 * The operations agent's connection (`/ops`; docs/connection.md "Operations connections"): the ops round's and the fix
 * runs' tools, each one method of Home's OpsAgentApi on the binding `HOME_OPS_AGENT` (props role `agent`) and on no
 * other binding (ops-tools.ts). Reads need no lease; the round's writes carry its lease id and token from ops_checkin,
 * a fix run's report its lock from ops_fix_list. `ops_run` only asks Home for the T1 operation or the T2 proposal of the
 * rule that applies to an item: Home checks it against the owner's policy and its caps, and the app runs what Home
 * starts. A round of an assistant that is no longer in charge (assistants.ts) is refused here and never reaches Home,
 * which would count it as a second round of the day. The assistant's schedule registry learns from ops_checkin alone that a round ran and how it ended
 * (schedule-tools.ts). This file holds every registration of this connection; ops-server.ts only composes it.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { assistantOf } from './assistants.ts';
import { AGENT_WRITE, dispatch, READ, requestOf, SERVED } from './ops-tools.ts';
import { type AssistantRecordStores, OTHER_ASSISTANT, roundHeldBack, roundReported } from './schedule-tools.ts';
import { answer } from './source-tools.ts';

export interface OpsAgentToolEnv {
  /** Home's OpsAgentApi with the props `{ role: "agent" }` (wrangler.toml). */
  HOME_OPS_AGENT: W.OpsAgentService;
}

/** This connection's tools, exactly. */
export const OPS_AGENT_TOOLS = [
  'ops_checkin',
  'ops_overview',
  'ops_items_list',
  'ops_item_get',
  'ops_run',
  'ops_item_update',
  'ops_fix_list',
  'ops_fix_report',
  'ops_selftest',
] as const;

const checkin = requestOf('checkin').refine(
  (input) =>
    input.action === 'start'
      ? input.lease_id === undefined &&
        input.token === undefined &&
        input.outcome === undefined &&
        input.suggestions === undefined
      : input.lease_id !== undefined && input.token !== undefined && input.outcome !== undefined,
  'start takes no other field; end takes lease_id, token and outcome, and may take suggestions.',
);
/** Home's own answer to a start it refuses, with this server's code: another assistant is in charge. */
const HELD_BACK = {
  ok: false,
  code: OTHER_ASSISTANT,
  home_path: null,
  lease_id: null,
  token: null,
  expires_at: null,
} satisfies W.CheckinResponse;
// The agent's reset of the self-test item is a write of its round (Home's design "Self-test item").
const selftest = requestOf('resetSelftest').required({ lease_id: true, token: true });
/** The other tools' inputs, built once with the module, as checkin's and selftest's are (ops-tools.ts). */
const INPUTS = {
  readOverview: requestOf('readOverview'),
  readItems: requestOf('readItems'),
  readItem: requestOf('readItem'),
  runItemOp: requestOf('runItemOp'),
  writeItem: requestOf('writeItem'),
  readFixes: requestOf('readFixes'),
  reportFix: requestOf('reportFix'),
};

export function registerOpsAgentTools(server: McpServer, env: OpsAgentToolEnv, records?: AssistantRecordStores): void {
  const home = env.HOME_OPS_AGENT;
  const call = (method: keyof W.OpsAgentService) => (input: unknown) =>
    answer('OPS', () => dispatch(home, method, input));

  server.registerTool(
    'ops_checkin',
    {
      title: 'Start or end the ops round',
      description:
        "Start or end the ops round. start answers the lease_id and token that every other write of the round carries. End takes them back with its outcome (ok or a code) and at most three suggestions. Home grants one lease at a time, in the round's window only. A start outside it lowers the agent mode. other_assistant: end at once, say nothing.",
      inputSchema: checkin,
      annotations: AGENT_WRITE,
    },
    (input, ctx) =>
      answer('OPS', async () => {
        if (roundHeldBack(records, input, assistantOf(ctx), Date.now())) return HELD_BACK;
        const reply = await dispatch(home, 'checkin', input);
        roundReported(records, input, reply, Date.now());
        return reply;
      }),
  );

  server.registerTool(
    'ops_overview',
    {
      title: 'Ops overview',
      description:
        "Open items by state, agent mode, headline numbers, the round's instructions and its recent suggestions." +
        ' ' +
        SERVED,
      inputSchema: INPUTS.readOverview,
      annotations: READ,
    },
    call('readOverview'),
  );

  server.registerTool(
    'ops_items_list',
    {
      title: 'List ops items',
      description: 'A page of items (M-n), the open ones or by state and app. next goes into after.',
      inputSchema: INPUTS.readItems,
      annotations: READ,
    },
    call('readItems'),
  );

  server.registerTool(
    'ops_item_get',
    {
      title: 'Read an ops item',
      description:
        "One item: evidence, the rule that applies, attempts left, newest runs, the paths a fix may touch (fix_scope) and the owner's note, which never widens what may run.",
      inputSchema: INPUTS.readItem,
      annotations: READ,
    },
    call('readItem'),
  );

  server.registerTool(
    'ops_run',
    {
      title: "Run the rule's operation",
      description:
        "Ask Home for the operation of the rule that applies to an item: T1 runs, T2 becomes a proposal and needs plan. Home picks the target and checks the caps. A run is queued: read the item after Home's next check.",
      inputSchema: INPUTS.runItemOp,
      annotations: AGENT_WRITE,
    },
    call('runItemOp'),
  );

  server.registerTool(
    'ops_item_update',
    {
      title: 'Update an ops item',
      description:
        'Record one event of an item: start, fixed, harmless (rule_id and reason), escalate (rule_id and plan), verified or verify_failed. item_changed: read the item again.',
      inputSchema: INPUTS.writeItem,
      annotations: AGENT_WRITE,
    },
    call('writeItem'),
  );

  server.registerTool(
    'ops_fix_list',
    {
      title: 'List approved fixes',
      description:
        'For a fix run only: the approved code changes and the items to explain, each locked to this run with its signal as it is now (judge by that, a plan may be older), and suggestions to pass on.',
      inputSchema: INPUTS.readFixes,
      annotations: AGENT_WRITE,
    },
    call('readFixes'),
  );

  server.registerTool(
    'ops_fix_report',
    {
      title: 'Report a fix',
      description:
        "For a fix run only: a locked fix's result: merged (commit, pull_request), ci_failed, failed (plan) or explained (reason, days it stays aside, pull_request).",
      inputSchema: INPUTS.reportFix,
      annotations: AGENT_WRITE,
    },
    call('reportFix'),
  );

  server.registerTool(
    'ops_selftest',
    {
      title: 'Reset the self-test item',
      description:
        "Under the round's lease, create or reset Home's one synthetic item for a scenario, to try the round's writes. Never a real item.",
      inputSchema: selftest,
      annotations: AGENT_WRITE,
    },
    call('resetSelftest'),
  );
}
