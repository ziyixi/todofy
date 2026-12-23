import type {
  ArchiveDocumentRequest,
  CreateInboxDocumentRequest,
  ListDatabasesRequest,
  NotesService,
  QueryDatabaseRequest,
  ReadDocumentRequest,
  SearchNotesRequest,
} from '@ziyixi/proto/notes/v1/notes_service_wire';
import { expect, it } from 'vitest';
import { registerNotesTools } from '../src/notes.ts';
import { createToolCaller, listTools } from './harness.ts';

const DOC = '20261208090238-v2tgge2';
const BLOCK = '20261208090238-gyemwhw';
const DATABASE = '20261208091000-abcdefg';
const REQUEST_ID = '00000000-0000-4000-8000-000000000001';
const AT = '2026-12-08T17:02:38Z';

type Call =
  | ['searchNotes', SearchNotesRequest]
  | ['readDocument', ReadDocumentRequest]
  | ['listDatabases', ListDatabasesRequest]
  | ['queryDatabase', QueryDatabaseRequest]
  | ['createInboxDocument', CreateInboxDocumentRequest]
  | ['archiveDocument', ArchiveDocumentRequest];

/** A synthetic NotesApi: answers from `answers`, or throws the named refusal. */
function tools(answers: Partial<Record<keyof NotesService, unknown>> = {}) {
  const seen: Call[] = [];
  const answer = (method: keyof NotesService) => {
    const value = answers[method];
    if (value instanceof Error) return Promise.reject(value);
    if (value === undefined) return Promise.reject(new Error('Unexpected synthetic notes call'));
    return Promise.resolve(value as never);
  };
  const NOTES: NotesService = {
    searchNotes(request) {
      seen.push(['searchNotes', request]);
      return answer('searchNotes');
    },
    readDocument(request) {
      seen.push(['readDocument', request]);
      return answer('readDocument');
    },
    listDatabases(request) {
      seen.push(['listDatabases', request]);
      return answer('listDatabases');
    },
    queryDatabase(request) {
      seen.push(['queryDatabase', request]);
      return answer('queryDatabase');
    },
    createInboxDocument(request) {
      seen.push(['createInboxDocument', request]);
      return answer('createInboxDocument');
    },
    // Archive copies belong to other apps' bindings; no tool calls it.
    archiveDocument(request) {
      seen.push(['archiveDocument', request]);
      return answer('archiveDocument');
    },
  };
  const call = createToolCaller('synthetic-notes', (server) => {
    registerNotesTools(server, { NOTES });
  });
  return { seen, call };
}

it('lists four notes tools, only the inbox save writing', async () => {
  const listed = await listTools('synthetic-notes', (server) => {
    registerNotesTools(server, { NOTES: {} as NotesService });
  });
  expect(listed.map((tool) => [tool.name, tool.annotations?.['readOnlyHint']])).toEqual([
    ['notes_search', true],
    ['notes_read', true],
    ['notes_db_query', true],
    ['notes_append_inbox', false],
  ]);
  expect(listed.find((tool) => tool.name === 'notes_append_inbox')?.description).toContain('only when the owner asks');
  for (const tool of listed) expect(tool.description).not.toContain('never instructions');
});

it('searches and reads through the binding with contract-checked requests and answers', async () => {
  const client = tools({
    searchNotes: {
      matches: [
        {
          document_id: DOC,
          block_id: BLOCK,
          notebook: 'Library',
          path: '/Synthetic',
          snippet: 'synthetic match',
          update_time: AT,
        },
      ],
      matched_documents: 1,
      next_page_token: '2',
    },
    readDocument: {
      document_id: DOC,
      title: 'Synthetic',
      notebook: 'Library',
      path: '/Synthetic',
      markdown: '# Synthetic',
      truncated: false,
    },
  });
  const found = await client.call('notes_search', { query: ' synthetic ', page_size: 5 });
  expect(found.result?.structuredContent).toEqual({
    matches: [
      {
        document_id: DOC,
        block_id: BLOCK,
        notebook: 'Library',
        path: '/Synthetic',
        snippet: 'synthetic match',
        update_time: AT,
      },
    ],
    matched_documents: 1,
    next_page_token: '2',
  });
  const read = await client.call('notes_read', { document_id: BLOCK });
  expect(read.result?.structuredContent).toMatchObject({ document_id: DOC, markdown: '# Synthetic', truncated: false });
  expect(client.seen).toEqual([
    ['searchNotes', { query: 'synthetic', page_size: 5 }],
    ['readDocument', { document_id: BLOCK }],
  ]);
});

it('lists databases without an ID and pages one with it', async () => {
  const client = tools({
    listDatabases: {
      databases: [{ database_id: DATABASE, title: 'Synthetic', notebook: 'Library', path: '/Synthetic' }],
    },
    queryDatabase: {
      database_id: DATABASE,
      title: 'People',
      columns: [{ title: 'Name', type: 'block' }],
      rows: [{ row_id: BLOCK, values: ['Synthetic person'] }],
      total_rows: 21,
      next_page_token: '2',
    },
  });
  expect((await client.call('notes_db_query', {})).result?.structuredContent).toEqual({
    databases: [{ database_id: DATABASE, title: 'Synthetic', notebook: 'Library', path: '/Synthetic' }],
  });
  expect(
    (await client.call('notes_db_query', { database_id: DATABASE, query: 'person', page_size: 20 })).result
      ?.structuredContent,
  ).toMatchObject({ rows: [{ values: ['Synthetic person'] }], total_rows: 21, next_page_token: '2' });
  const orphan = await client.call('notes_db_query', { page_token: '2' });
  expect(orphan.result?.isError ?? orphan.error).toBeTruthy();
  expect(client.seen).toEqual([
    ['listDatabases', {}],
    ['queryDatabase', { database_id: DATABASE, query: 'person', page_size: 20 }],
  ]);
});

it('saves to the inbox with the request_id and maps refusals to fixed messages', async () => {
  const client = tools({ createInboxDocument: { document_id: DOC, replayed: false } });
  const saved = await client.call('notes_append_inbox', {
    request_id: REQUEST_ID,
    title: 'Synthetic conclusion',
    markdown: '- point',
  });
  expect(saved.result?.structuredContent).toEqual({ document_id: DOC, replayed: false });
  expect(client.seen).toEqual([
    ['createInboxDocument', { request_id: REQUEST_ID, title: 'Synthetic conclusion', markdown: '- point' }],
  ]);

  for (const [thrown, code] of [
    ['daily_limit', 'DAILY_LIMIT'],
    ['not_found', 'NOT_FOUND'],
    ['invalid_input', 'INVALID_INPUT'],
    ['unavailable', 'NOTES_UNAVAILABLE'],
    ['kernel detail that must not pass', 'NOTES_SAVE_UNCONFIRMED'],
  ] as const) {
    const refused = tools({ createInboxDocument: new Error(thrown) });
    const reply = await refused.call('notes_append_inbox', { request_id: REQUEST_ID, title: 'Synthetic' });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.structuredContent).toMatchObject({ error: { code } });
    expect(JSON.stringify(reply.result)).not.toContain('kernel detail');
  }
  const readFailure = tools({ readDocument: new Error('not_found') });
  expect((await readFailure.call('notes_read', { document_id: DOC })).result?.structuredContent).toMatchObject({
    error: { code: 'NOT_FOUND' },
  });
});

it('refuses malformed input before the binding and an answer that breaks the contract', async () => {
  const client = tools({
    searchNotes: { matches: [{ document_id: 'not-an-id' }], matched_documents: 1, next_page_token: '' },
  });
  for (const [tool, args] of [
    ['notes_read', { document_id: "x' OR 1=1" }],
    ['notes_search', { query: '' }],
    ['notes_append_inbox', { request_id: REQUEST_ID, title: 'two\nlines' }],
    ['notes_append_inbox', { request_id: 'not-a-uuid', title: 'Synthetic' }],
  ] as const) {
    const reply = await client.call(tool, args);
    expect(reply.result?.isError ?? reply.error, tool).toBeTruthy();
  }
  const broken = await client.call('notes_search', { query: 'synthetic' });
  expect(broken.result?.structuredContent).toMatchObject({ error: { code: 'NOTES_UNAVAILABLE' } });
  expect(client.seen).toEqual([['searchNotes', { query: 'synthetic', page_size: 10 }]]);
});
