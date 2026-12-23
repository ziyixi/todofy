import { ProtocolError, type CallToolResult, type McpServer } from '@modelcontextprotocol/server';
import {
  workCheckpointSchema,
  workContextSchema,
  workCreateSchema,
  workExportSchema,
  workGetSchema,
  workListSchema,
  workReportSchema,
} from './work-model.ts';
import type { WorkStore } from './work-store.ts';

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { ...readOnly, readOnlyHint: false };

async function answer(
  action: () => Record<string, unknown> | Promise<Record<string, unknown>>,
): Promise<CallToolResult> {
  try {
    const result = await action();
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] };
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError(
      -32603,
      'Could not confirm the work-memory request. Retry a write with the same request_id and input.',
    );
  }
}

/** Source refresh is optional; the store itself neither polls services nor runs executors. */
export function registerWorkTools(
  server: McpServer,
  work: WorkStore,
  beforeRead?: () => Promise<unknown>,
  beforeWatchLink?: () => Promise<void>,
): void {
  server.registerTool(
    'work_context',
    {
      title: 'Read work context',
      description:
        'What to pick up at the start of a conversation: open work, unhandled reports first. sources.watch tells how current the linked watches are.',
      inputSchema: workContextSchema,
      annotations: readOnly,
    },
    (input) =>
      answer(async () => {
        const sources = await beforeRead?.();
        return { ...work.context(input), ...(sources ? { sources } : {}) };
      }),
  );

  server.registerTool(
    'work_list',
    {
      title: 'List work records',
      description: 'A page of work summaries, by state (default open) or by what they link to.',
      inputSchema: workListSchema,
      annotations: readOnly,
    },
    (input) => answer(() => work.list(input)),
  );

  server.registerTool(
    'work_get',
    {
      title: 'Read work and reports',
      description:
        'One work in full: checkpoint, links, history and the oldest unhandled reports. Reading does not mark them handled. sources.watch tells how current the linked watches are.',
      inputSchema: workGetSchema,
      annotations: readOnly,
    },
    (input) =>
      answer(async () => {
        const sources = await beforeRead?.();
        return { ...work.get(input), ...(sources ? { sources } : {}) };
      }),
  );

  server.registerTool(
    'work_create',
    {
      title: 'Create work memory',
      description:
        'Remember a job that goes on after this conversation and that the owner gave you: goal, scope, when it is done, next step.',
      inputSchema: workCreateSchema,
      annotations: write,
    },
    (input) =>
      answer(async () => {
        if (input.links.some((link) => link.type === 'watch')) await beforeWatchLink?.();
        return work.create(input);
      }),
  );

  server.registerTool(
    'work_checkpoint',
    {
      title: 'Save work checkpoint',
      description:
        'Save where a work stands, silently: what changed, one key fact or decision (entry), and the reports you handled. Finish it only after everything it owns is confirmed stopped or completed.',
      inputSchema: workCheckpointSchema,
      annotations: write,
    },
    (input) =>
      answer(async () => {
        if (input.changes.links?.some((link) => link.type === 'watch')) await beforeWatchLink?.();
        return work.checkpoint(input);
      }),
  );

  server.registerTool(
    'work_report',
    {
      title: 'Report external work progress',
      description:
        "Report what a linked source showed: progress, a question, a blocker or a result. It may notify the assistant. For the assistant's own notes use work_checkpoint. Keep report_id when you retry.",
      inputSchema: workReportSchema,
      annotations: write,
    },
    (input) => answer(() => work.report(input)),
  );

  server.registerTool(
    'work_export',
    {
      title: 'Export work memory',
      description: 'All work records and entries for a handover, or those of one work_id.',
      inputSchema: workExportSchema,
      annotations: readOnly,
    },
    (input) => answer(() => work.export(input)),
  );
}
