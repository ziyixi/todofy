import { ProtocolError, type CallToolResult, type McpServer } from '@modelcontextprotocol/server';
import {
  workCheckpointSchema,
  workContextSchema,
  workCreateSchema,
  workExportSchema,
  workListSchema,
  workReadSchema,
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
  const refreshed = async (read: () => Record<string, unknown>) => {
    const sources = await beforeRead?.();
    return { ...read(), ...(sources ? { sources } : {}) };
  };

  server.registerTool(
    'work_list',
    {
      title: 'List work records',
      description:
        'Work handed to you that goes on across conversations. Without state or link: what to pick up now, unhandled reports first; call it so at the start. Otherwise a page by state or by what they link to, open ones unless state says more. sources.watch tells how current the linked watches are.',
      inputSchema: workListSchema,
      annotations: readOnly,
    },
    (input) =>
      answer(() => {
        const { state, link_type, page_size, page_token } = input;
        if (state === undefined && link_type === undefined)
          return refreshed(() => work.context({ page_size, page_token }));
        return work.list(input);
      }),
  );

  server.registerTool(
    'work_get',
    {
      title: 'Read work and reports',
      description:
        'One work in full: checkpoint, links, history and the oldest unhandled reports. Reading does not mark them handled. export: every record for a handover, of all works without work_id; its next_page_token goes into entry_page_token.',
      inputSchema: workReadSchema,
      annotations: readOnly,
    },
    ({ export: whole, work_id, ...pages }) =>
      answer(() => {
        if (!whole && work_id !== undefined) return refreshed(() => work.get({ ...pages, work_id }));
        return work.export({ work_id, page_size: pages.entry_page_size, page_token: pages.entry_page_token });
      }),
  );

  server.registerTool(
    'work_context',
    {
      title: 'Read work context',
      description: 'Old name: work_list without state or link.',
      inputSchema: workContextSchema,
      annotations: readOnly,
    },
    (input) => answer(() => refreshed(() => work.context(input))),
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
      description: 'Old name: work_get with export.',
      inputSchema: workExportSchema,
      annotations: readOnly,
    },
    (input) => answer(() => work.export(input)),
  );
}
