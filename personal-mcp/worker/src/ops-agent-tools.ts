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
import { AGENT_WRITE, DATA, dispatch, READ, requestOf, SERVED } from './ops-tools.ts';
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
        "Start the ops round (action start) or end it (action end, with the round's lease_id and token and its outcome: ok, or the failure's code; and at most three suggestions, what the round saw but may not change itself, which Home hands to the next fix run for the owner's Claude project). Home grants one lease at a time and only inside the round's window; a start outside it is refused and lowers the agent mode; code other_assistant means the round is another assistant's now, or that you only try it, so the round ends at once and says nothing. Every other write of the round carries the lease_id and token; a lease that expires ends the round as failed. " +
        DATA,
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
        "Read the open items counted by state, the agent mode in effect, the headline numbers, the round's instructions and the rounds' recent suggestions (so a round repeats none); a headline with no source yet is listed in not_connected. Needs no lease. " +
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
      description:
        'Read a page of items by number (M-n): every open one, or those of one state, of one app or both. Follow next as after for the next page; limit is at most 50. Needs no lease. ' +
        DATA,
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
        "Read one item as the ops agent sees it: its evidence, the rule that applies (null when none does), the attempts that rule leaves, its newest runs with their verification, the paths of its app a code change may name and Home still approve itself (fix_scope: null when Home cannot tell), and the owner's note relayed by the assistant, which guides the diagnosis but never widens what may run. Needs no lease. " +
        DATA,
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
        "Ask Home for the operation of the rule that applies to an open item, under the round's lease and the item's current etag: the rule's T1 operation runs, or its T2 operation becomes a proposal with your fix plan (plan required then) for the owner to approve. Home takes only an operation that rule names, picks its target and hours itself, and checks the attempts and caps; it dispatches to the app, which runs it. A run is queued: verify it by reading the item after Home's next check. " +
        DATA,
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
        "Record one event of the item under the round's lease and its current etag: start, fixed, harmless (with the rule's id and a reason code), escalate (with the rule's id and a complete fix plan: conclusion, root cause with evidence and file and line, one recommendation, at most two alternatives, the consequence of doing nothing), verified or verify_failed. An etag the owner's decision changed is refused (item_changed): read the item again. " +
        DATA,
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
        "For a fix run only: list the approved code changes (the owner's, or Home's own by the policy), each with its approved scope and locked to this run (lock_id and token for ops_fix_report), and under explain the items waiting for the owner that Home may not approve itself, each locked so the run may report them explained (never any other result, and never a code change for them), and under suggestions the ops rounds' suggestions no run took yet, each handed out once for the run to pass to the owner's Claude project. Each fix and each item to explain carries its signal as Home last looked (active: whether it is still there, last_seen, its evidence now): judge by it, since a plan may describe an earlier cause. It takes no round lease and answers only in a fix-run window. " +
        DATA,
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
        "For a fix run only: report a locked fix's result with its lock_id and token and the item's etag: merged (with the commit and pull_request), ci_failed, failed (with a new fix plan), or explained (no change of the run's own is needed: reason dev_change, handed_off, transient or expected, days it stays set aside, and the pull_request that explains it). " +
        DATA,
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
        "Under the round's lease, create or reset Home's one synthetic self-test item to new for one scenario (t1_op, t2_proposal, harmless or needs_owner), to exercise the round's writes on it alone; its operations do nothing. request_id is a new UUID. Never a real item. " +
        DATA,
      inputSchema: selftest,
      annotations: AGENT_WRITE,
    },
    call('resetSelftest'),
  );
}
