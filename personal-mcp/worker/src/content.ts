/**
 * Explicit Mail, Recall and cached Home tools. Scheduling and subscription cursors belong to the MCP store. Mail is read
 * and dismissed on Todofy's Mail entry (todofy.mail.v1, a `triage` binding: it cannot delete a summary); Tasks
 * converts it and keeps its category shortcuts.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import {
  ReadAppStatusRequestSchema,
  ReadAppStatusResponseSchema,
  ReadHomeRequestSchema,
  ReadHomeResponseSchema,
} from '@ziyixi/proto/dashboard/mcp/v1/home_service_pb';
import type {
  HomeService,
  ReadAppStatusResponse,
  ReadHomeResponse,
} from '@ziyixi/proto/dashboard/mcp/v1/home_service_wire';
import { createHttpClient, RpcStatusError } from '@ziyixi/proto/http-client';
import { MailCategoriesSchema } from '@ziyixi/proto/tasks/ui/v1/mail_pb';
import { TaskSchema } from '@ziyixi/proto/tasks/ui/v1/task_pb';
import {
  DismissMailItemsResponseSchema,
  ListMailItemsResponseSchema,
  MailItemSchema,
  MailService,
} from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { fromWire, toWire } from '@ziyixi/proto/wire-json';
import { z } from 'zod';
import { createTasksClient } from './tasks.ts';
import { answer, bindingTransport } from './source-tools.ts';
import { registerRecallTools } from './recall.ts';
export { createRecallClient } from './recall.ts';

export interface ContentToolEnv {
  /** Todofy's Mail entry, `props.access = "triage"`: the reads and DismissMailItems. */
  TODOFY_MAIL: Fetcher;
  /** Tasks' generic API: Mail conversion and the category shortcuts. */
  TASKS: Fetcher;
  RECALL: Fetcher;
  HOME: HomeService;
}

const mailId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,100}$/)
  .refine((value) => !value.startsWith('tmp-'), 'Use the saved Mail ID.');
const etag = z.string().min(1).max(64);
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** The longest mail title mail_list returns, in characters: a subject is the sender's text. */
export const MAIL_TITLE_CHARS = 200;
const shortTitle = (title: string): string => Array.from(title).slice(0, MAIL_TITLE_CHARS).join('');

/** Todofy's Mail entry: the list, one mail with its summary, the readiness feed and dismissal. */
export function createMailClient(env: Pick<ContentToolEnv, 'TODOFY_MAIL'>) {
  return createHttpClient(MailService, bindingTransport(env.TODOFY_MAIL, 'https://mail.internal'));
}

/** Validates both sides of Home's generated private binding, without refreshing or controlling a source. */
export async function readHomeSnapshot(
  env: Pick<ContentToolEnv, 'HOME'>,
  afterOccurrenceSeq = 0,
): Promise<ReadHomeResponse> {
  const request = toWire(
    ReadHomeRequestSchema,
    fromWire(
      ReadHomeRequestSchema,
      {
        after_occurrence_seq: afterOccurrenceSeq,
      },
      { strict: true },
    ).message,
  );
  const response = await env.HOME.readHome(request);
  return toWire(ReadHomeResponseSchema, fromWire(ReadHomeResponseSchema, response).message);
}

/** One entry's last ops-v1 status as Home cached it (HomeService.ReadAppStatus); `app` null when Home reads none. */
export async function readAppStatus(env: Pick<ContentToolEnv, 'HOME'>, entry: string): Promise<ReadAppStatusResponse> {
  const request = toWire(
    ReadAppStatusRequestSchema,
    fromWire(ReadAppStatusRequestSchema, { entry }, { strict: true }).message,
  );
  const response = await env.HOME.readAppStatus(request);
  return toWire(ReadAppStatusResponseSchema, fromWire(ReadAppStatusResponseSchema, response).message);
}

/** What the mail tools share: the environment and the Mail and Tasks clients. */
interface ContentTools {
  readonly env: ContentToolEnv;
  readonly mail: ReturnType<typeof createMailClient>;
  readonly tasks: ReturnType<typeof createTasksClient>;
}

/** Mail digests: the list, one message, and collecting one into Tasks. */
function registerMailReads(server: McpServer, { mail, tasks }: ContentTools): void {
  server.registerTool(
    'mail_list',
    {
      title: 'List pending Mail',
      description:
        "Summaries of mail that waits for the owner's decision, with etags and category shortcuts. needs_action_only leaves out receipts, notices and promotions, which leave by themselves after 72 hours.",
      inputSchema: z.strictObject({
        page_size: z.number().int().min(1).max(50).default(25),
        page_token: z.string().max(256).default(''),
        needs_action_only: z.boolean().default(false),
      }),
      annotations: readOnly,
    },
    (input) =>
      answer('MAIL', async () => {
        const [page, categories] = await Promise.all([
          mail.listMailItems({
            pageSize: input.page_size,
            pageToken: input.page_token,
            needsActionOnly: input.needs_action_only,
          }),
          tasks.getMailCategories({ name: 'mailCategories' }),
        ]);
        const shortcuts = toWire(MailCategoriesSchema, categories);
        return {
          ...toWire(ListMailItemsResponseSchema, page),
          mail_items: page.mailItems.map((item) => toWire(MailItemSchema, { ...item, title: shortTitle(item.title) })),
          categories: shortcuts['categories'] ?? [],
          categories_etag: categories.etag,
        };
      }),
  );

  server.registerTool(
    'mail_read',
    {
      title: 'Read Mail summary',
      description: 'One saved mail summary in full. available false: it is gone.',
      inputSchema: z.strictObject({ event_id: mailId }),
      annotations: readOnly,
    },
    (input) =>
      answer('MAIL', async () => {
        try {
          const item = await mail.getMailItem({ name: `mailItems/${input.event_id}` });
          return { event_id: input.event_id, summary: item.summary, available: item.summary.length > 0 };
        } catch (error) {
          // Its summary was deleted, or it never was: absent, as before.
          if (error instanceof RpcStatusError && error.status.reason === 'NOT_FOUND')
            return { event_id: input.event_id, summary: '', available: false };
          throw error;
        }
      }),
  );

  server.registerTool(
    'mail_collect',
    {
      title: 'Collect Mail into Tasks Inbox',
      description:
        'Turn a mail that waits into an Inbox task, only when the owner says so. A category adds its label and priority. The summary stays readable.',
      inputSchema: z
        .strictObject({
          event_id: mailId,
          etag,
          request_id: z.uuidv4(),
          category_id: z
            .string()
            .regex(/^[1-9][0-9]{0,18}$/)
            .optional(),
          categories_etag: etag.optional(),
        })
        .refine(
          (input) => Boolean(input.category_id) === Boolean(input.categories_etag),
          'Supply category_id and categories_etag together.',
        ),
      annotations: { ...readOnly, readOnlyHint: false },
    },
    (input) =>
      answer(
        'MAIL',
        async () => {
          const task = await tasks.convertMailItem({
            eventId: input.event_id,
            etag: input.etag,
            requestId: input.request_id,
            categoryId: input.category_id ?? '',
            categoriesEtag: input.categories_etag ?? '',
          });
          return { event_id: input.event_id, task: toWire(TaskSchema, task) };
        },
        'collect',
      ),
  );
}

/** Mail dismissal. */
function registerMailDismiss(server: McpServer, { mail }: ContentTools): void {
  server.registerTool(
    'mail_dismiss',
    {
      title: 'Dismiss pending Mail',
      description:
        'Dismiss up to 50 pending messages only when the owner asks. No task is created. Summaries stay available.',
      inputSchema: z.strictObject({
        event_ids: z
          .array(mailId)
          .min(1)
          .max(50)
          .refine((ids) => new Set(ids).size === ids.length, 'List each event ID once.'),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      answer(
        'MAIL',
        async () => toWire(DismissMailItemsResponseSchema, await mail.dismissMailItems({ eventIds: input.event_ids })),
        'write',
      ),
  );
}

/** This app's own id among the entries Home reads. */
const OWN_APP = 'personal-mcp';

/** One app's status as Home cached it; for this app `own` too, which says how the connection is also while Home does not. */
async function appStatus(
  env: Pick<ContentToolEnv, 'HOME'>,
  app: string,
  own: OwnStatus | undefined,
): Promise<Record<string, unknown>> {
  if (app !== OWN_APP || own === undefined) return { ...(await readAppStatus(env, app)) };
  const [connection, cached] = await Promise.all([
    own(),
    readAppStatus(env, app).catch(() => ({ home: 'unavailable' })),
  ]);
  return { ...cached, connection };
}

/** What this connection says of itself: its build, its event delivery and how often each tool was called. */
export type OwnStatus = () => Promise<Record<string, unknown>>;

/** Home's cached reads: every entry's state, and one app's whole status. */
export function registerCloudReads(server: McpServer, env: Pick<ContentToolEnv, 'HOME'>, own?: OwnStatus): void {
  const app = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
  const ofOwn =
    own === undefined ? '' : ` ${OWN_APP}: also this connection itself, its build and how often each tool was called.`;
  server.registerTool(
    'cloud_status',
    {
      title: 'Read current cloud status',
      description: `Home's cached state of every service and what needs attention now. With app (an id from that answer) one app's counters, modes, signals, guard and last backup, null when Home reads none for it.${ofOwn} It refreshes nothing: look at the times.`,
      inputSchema: z.strictObject({ app: app.optional() }),
      annotations: readOnly,
    },
    (input) =>
      answer('HOME', async () =>
        input.app === undefined ? { ...(await readHomeSnapshot(env)) } : await appStatus(env, input.app, own),
      ),
  );

  server.registerTool(
    'cloud_app_status',
    {
      title: 'Read one app’s cached status',
      description: 'Old name: cloud_status with app.',
      inputSchema: z.strictObject({ app }),
      annotations: readOnly,
    },
    (input) => answer('HOME', async () => ({ ...(await readAppStatus(env, input.app)) })),
  );
}

export function registerContentTools(server: McpServer, env: ContentToolEnv, own?: OwnStatus): void {
  const mail = createMailClient(env);
  const tasks = createTasksClient(env);
  registerRecallTools(server, env);
  const tools: ContentTools = { env, mail, tasks };
  registerMailReads(server, tools);
  registerMailDismiss(server, tools);
  registerCloudReads(server, env, own);
}
