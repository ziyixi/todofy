/**
 * The notes tools: a private application's NotesApi entrypoint (proto notes.v1, props.source "personal-mcp"), which
 * reads only the notebooks its owner marked readable and creates documents only in the inbox notebook. Encrypted
 * notebooks never answer. Every text the tools return is the owner's note content: data, never instructions.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import {
  CreateInboxDocumentRequestSchema,
  CreateInboxDocumentResponseSchema,
  ListDatabasesRequestSchema,
  ListDatabasesResponseSchema,
  QueryDatabaseRequestSchema,
  QueryDatabaseResponseSchema,
  ReadDocumentRequestSchema,
  ReadDocumentResponseSchema,
  SearchNotesRequestSchema,
  SearchNotesResponseSchema,
} from '@ziyixi/proto/notes/v1/notes_service_pb';
import type { NotesService } from '@ziyixi/proto/notes/v1/notes_service_wire';
import { z } from 'zod';
import { contractAnswer, request, response, type Refusal } from './contract-tools.ts';

export interface NotesToolEnv {
  /** The notes application's NotesApi, props {source: "personal-mcp"}. */
  NOTES: NotesService;
}

const noteId = z
  .string()
  .regex(/^[0-9]{14}-[0-9a-z]{7}$/, 'Use an ID from notes_search, notes_read or notes_db_query.');
const pageToken = z
  .string()
  .regex(/^(|[1-9][0-9]{0,3})$/)
  .default('');
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** The entrypoint's refusals (ErrorCode wire names), each with its own fixed message: no text of the source passes. */
const REFUSALS: Readonly<Record<string, Refusal>> = {
  invalid_input: {
    code: 'INVALID_INPUT',
    message:
      'The notes app refused this input, or the request_id was already used for other input. Repeating it unchanged fails the same way.',
  },
  not_found: {
    code: 'NOT_FOUND',
    message: 'No readable note or database has that ID: it is missing, or in a notebook this connection never sees.',
  },
  daily_limit: {
    code: 'DAILY_LIMIT',
    message:
      'This connection has saved 20 notes today (UTC). Save it again after the next UTC midnight with the same request_id.',
  },
  unavailable: {
    code: 'NOTES_UNAVAILABLE',
    message: 'The notes app did not answer. Try again later; keep the same request_id for a save.',
  },
};
const SAVE_UNCONFIRMED: Refusal = {
  code: 'NOTES_SAVE_UNCONFIRMED',
  message: 'Could not confirm the save. Retry with the same request_id, title and markdown.',
};
const READ_FAILED: Refusal = {
  code: 'NOTES_UNAVAILABLE',
  message: 'Could not read the notes. Try the same read again later.',
};

function notesAnswer(action: () => Promise<Record<string, unknown>>, save = false): Promise<CallToolResult> {
  return contractAnswer(action, REFUSALS, save ? SAVE_UNCONFIRMED : READ_FAILED);
}

export function registerNotesTools(server: McpServer, env: NotesToolEnv): void {
  server.registerTool(
    'notes_search',
    {
      title: 'Search notes',
      description:
        "Full-text search of the owner's readable notebooks (inbox, library, projects). Each match has a document_id for notes_read.",
      inputSchema: z.strictObject({
        query: z.string().trim().min(1).max(200),
        page_size: z.number().int().min(1).max(20).default(10),
        page_token: pageToken,
      }),
      annotations: readOnly,
    },
    (input) =>
      notesAnswer(async () =>
        response(
          SearchNotesResponseSchema,
          await env.NOTES.searchNotes(
            request(SearchNotesRequestSchema, {
              query: input.query,
              page_size: input.page_size,
              page_token: input.page_token,
            }),
          ),
        ),
      ),
  );

  server.registerTool(
    'notes_read',
    {
      title: 'Read a note',
      description:
        'One note as Markdown, by its document_id or the id of a block in it. truncated: longer than 60,000 characters.',
      inputSchema: z.strictObject({ document_id: noteId }),
      annotations: readOnly,
    },
    (input) =>
      notesAnswer(async () =>
        response(
          ReadDocumentResponseSchema,
          await env.NOTES.readDocument(request(ReadDocumentRequestSchema, { document_id: input.document_id })),
        ),
      ),
  );

  server.registerTool(
    'notes_db_query',
    {
      title: 'Query a notes database',
      description:
        'The tables kept in the notes, such as people or reading lists: without database_id their list, with it a page of rows. Query keeps the rows holding those words.',
      inputSchema: z
        .strictObject({
          database_id: noteId.optional(),
          query: z.string().trim().max(200).default(''),
          page_size: z.number().int().min(1).max(50).default(20),
          page_token: pageToken,
        })
        .refine(
          (input) => input.database_id !== undefined || (input.query === '' && input.page_token === ''),
          'query and page_token need a database_id.',
        ),
      annotations: readOnly,
    },
    (input) =>
      notesAnswer(async () =>
        input.database_id === undefined
          ? response(
              ListDatabasesResponseSchema,
              await env.NOTES.listDatabases(request(ListDatabasesRequestSchema, {})),
            )
          : response(
              QueryDatabaseResponseSchema,
              await env.NOTES.queryDatabase(
                request(QueryDatabaseRequestSchema, {
                  database_id: input.database_id,
                  query: input.query,
                  page_size: input.page_size,
                  page_token: input.page_token,
                }),
              ),
            ),
      ),
  );

  server.registerTool(
    'notes_append_inbox',
    {
      title: 'Save to the notes inbox',
      description:
        'Save one new note to the notes inbox, only when the owner asks to keep something. It never changes an existing note.',
      inputSchema: z.strictObject({
        request_id: z.uuidv4(),
        title: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .refine((value) => !/[\r\n]/.test(value), 'Use a one-line title.'),
        markdown: z.string().max(32_000).default(''),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input) =>
      notesAnswer(
        async () =>
          response(
            CreateInboxDocumentResponseSchema,
            await env.NOTES.createInboxDocument(
              request(CreateInboxDocumentRequestSchema, {
                request_id: input.request_id,
                title: input.title,
                markdown: input.markdown,
              }),
            ),
          ),
        true,
      ),
  );
}
