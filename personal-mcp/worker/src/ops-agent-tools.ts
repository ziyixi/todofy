/**
 * The repair run's connection (`/ops`; docs/connection.md "Operations connections"): each tool is one method of Home's
 * OpsAgentApi on the binding `HOME_OPS_AGENT` (props role `agent`) and on no other binding (ops-tools.ts). Home wakes the
 * run when errors wait that neither pass by themselves nor have a ready operation. The run takes them with
 * `ops_fix_list`, each locked for it, and ends each with `ops_fix_report`, which carries that lock. The other tools read.
 * Nothing here decides for the owner: what only they can give is a report (`ask`), which the owner's assistant passes on
 * from its own connection (ops-owner-tools.ts). This file holds every registration of this connection but
 * `schedule_finish`; ops-server.ts only composes it.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import type * as W from '@ziyixi/proto/dashboard/ops/v1/ops_agent_wire';
import { AGENT_WRITE, dispatch, READ, requestOf } from './ops-tools.ts';
import { answer } from './source-tools.ts';

export interface OpsAgentToolEnv {
  /** Home's OpsAgentApi with the props `{ role: "agent" }` (wrangler.toml). */
  HOME_OPS_AGENT: W.OpsAgentService;
}

/** This connection's tools, exactly. */
export const OPS_AGENT_TOOLS = [
  'ops_overview',
  'ops_items_list',
  'ops_item_get',
  'ops_fix_list',
  'ops_fix_report',
] as const;

/** What each result of a repair carries beside its summary; Home takes no report without it. */
const REPORTED: Readonly<Record<W.ReportFixRequest['result'], readonly (keyof W.ReportFixRequest)[]>> = {
  merged: ['commit', 'pull_request'],
  explained: ['reason', 'days'],
  failed: [],
  ask: ['ask', 'step'],
};

/** The tools' inputs, built once with the module (ops-tools.ts). */
const INPUTS = {
  readOverview: requestOf('readOverview'),
  readItems: requestOf('readItems', {
    state: 'Leave out for the open ones.',
    app: "The app's id. dashboard is Home, cloudflare the account.",
    after: 'next of the page before.',
  }),
  readItem: requestOf('readItem'),
  readFixes: requestOf('readFixes'),
  reportFix: requestOf('reportFix', {
    lock_id: "From the ticket's lock.",
    token: "From the ticket's lock.",
    commit: 'merged: the full SHA on main.',
    reason:
      'explained: dev_change (work under way or a recent merge causes it and takes care of it), handed_off (somebody else has it), transient (it passed by itself) or expected (it works as intended).',
    days: 'explained: how many days it stays set aside. If the error is still there then, it opens again.',
    pull_request: 'merged: the one that repaired it. Otherwise one that explains it, if any.',
    summary:
      'What was wrong and what was done, in a few plain Chinese sentences without technical words: the owner hears them.',
    ask: 'ask: money (it costs something), access (wider rights), delete (data goes for good), login (only they can sign in) or step (only they can do it).',
    step: 'ask: one plain Chinese sentence without technical words, what a yes means included. For login and step the smallest thing to do, otherwise a question they answer with yes or no. No answer means no.',
  })
    // The wire cannot require it: the field is newer than the message.
    .required({ summary: true })
    .refine(
      (input) => REPORTED[input.result as W.ReportFixRequest['result']].every((field) => input[field] !== undefined),
      'merged needs commit and pull_request, explained needs reason and days, ask needs ask and step.',
    ),
};

export function registerOpsAgentTools(server: McpServer, env: OpsAgentToolEnv): void {
  const home = env.HOME_OPS_AGENT;
  const call = (method: keyof W.OpsAgentService) => (input: unknown) =>
    answer('OPS', () => dispatch(home, method, input));

  server.registerTool(
    'ops_overview',
    {
      title: 'Ops overview',
      description:
        'How many items are in each state and who has the open ones: home (its own operation), claude (the repair run), owner, or joined (they go when their cause does). Also the agent mode and the headline numbers.',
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
        'The errors Home keeps as items (M-n), a page at a time: what each is called, what the owner is missing (loss), who has it and the error it follows from (cause).',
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
        "One item in full: its error's card, Home's evidence, the last report on it, the newest operations run for it, the items that follow from it (joined) and where a change most likely belongs (root). The owner's note guides the work and allows nothing more.",
      inputSchema: INPUTS.readItem,
      annotations: READ,
    },
    call('readItem'),
  );

  server.registerTool(
    'ops_fix_list',
    {
      title: 'Take what waits for a repair',
      description:
        'For the repair run only: takes the items that wait for it, each as ops_item_get shows it and locked for this run until lock.expires_at. why says what is wanted: claude (repair it), op_failed (the ready operation did not help), recurs (it came back three times in 30 days: find the root cause), no_card (repair it and register its card) or owner (they answered, or left a note). Repair commits carry the grant of their repository as the trailer Ops-Fix-Grant: public_grant, or private_grant, which never goes into a public commit. End every ticket with ops_fix_report, then call again while more is true. No tickets: end the run.',
      inputSchema: INPUTS.readFixes,
      annotations: AGENT_WRITE,
    },
    call('readFixes'),
  );

  server.registerTool(
    'ops_fix_report',
    {
      title: 'Report a repair',
      description:
        'For the repair run only: how one ticket ended. merged: the repair is on main, and Home checks that the error goes. explained: nothing has to change now, or somebody else changes it. failed: the try did not work, and Home hands the item out again a day later. ask: everything else is done or tried, and only the owner can give the rest.',
      inputSchema: INPUTS.reportFix,
      annotations: AGENT_WRITE,
    },
    call('reportFix'),
  );
}
