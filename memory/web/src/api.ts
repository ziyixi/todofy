/** The owner API (proto/memory/ui/v1) on this origin: Access cookies, JSON mutations with the CSRF header. */
import { askingAlways } from '@ziyixi/offline-shell/quick';
import { sameOriginSend, withApiErrors, withRetry } from '@ziyixi/owner-client';
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { MessageInitShape } from '@ziyixi/proto/protobuf';
import type { MemoryDream } from '@ziyixi/proto/memory/ui/v1/dream_pb';
import type { Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import {
  MemoryUiService,
  type MemoryUse,
  type RollbackMemoryDreamResponse,
  type SaveMemoryRequestSchema,
  type SaveMemoryResponse,
} from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';

export { ApiError, errorMessage } from '@ziyixi/owner-client';

/** The page opens from the device; what is remembered is asked anew and never kept there. */
const api = withApiErrors(createHttpClient(MemoryUiService, askingAlways(sameOriginSend())));

/** The most pages of the history that are read: the newest 2,000 changes. */
const PAGES_MAX = 10;

interface Page {
  readonly memories: Memory[];
  readonly nextPageToken: string;
}

async function pages(read: (pageToken: string) => Promise<Page>): Promise<Memory[]> {
  const all: Memory[] = [];
  let pageToken = '';
  for (let count = 0; count < PAGES_MAX; count += 1) {
    const page = await read(pageToken);
    all.push(...page.memories);
    pageToken = page.nextPageToken;
    if (pageToken === '') break;
  }
  return all;
}

export const listMemories = (): Promise<Memory[]> => pages((pageToken) => api.listMemories({ pageToken }));

/** Every memory at each of its revisions, newest first. */
export const listChanges = (): Promise<Memory[]> =>
  pages((pageToken) => api.listMemoryRevisions({ name: 'memories/-', pageToken }));

export const listUses = async (startDay: string, endDay: string): Promise<MemoryUse[]> =>
  (await api.queryMemoryUse({ startDay, endDay })).uses;

export async function listDreams(): Promise<MemoryDream[]> {
  const all: MemoryDream[] = [];
  let pageToken = '';
  for (let count = 0; count < PAGES_MAX; count += 1) {
    const page = await api.listMemoryDreams({ pageToken });
    all.push(...page.memoryDreams);
    pageToken = page.nextPageToken;
    if (pageToken === '') break;
  }
  return all;
}

export const rollbackDream = (name: string, memoryId = ''): Promise<RollbackMemoryDreamResponse> =>
  api.rollbackMemoryDream({ name, memoryId, requestId: crypto.randomUUID() });

export type Save = MessageInitShape<typeof SaveMemoryRequestSchema>;

/** Saves; a transient failure is repeated once, which changes nothing more. */
export const saveMemory = (save: Save): Promise<SaveMemoryResponse> => withRetry(() => api.saveMemory(save));

export const rollbackMemory = ({ name, etag }: Memory, revisionId: string): Promise<Memory> =>
  api.rollbackMemory({ name, revisionId, etag });

export async function deleteMemory({ name, etag }: Memory): Promise<void> {
  await api.deleteMemory({ name, etag });
}
