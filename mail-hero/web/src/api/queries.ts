/**
 * The reads several pages share, as TanStack Query options with one key each, so that a page reuses what another loaded
 * (and an invalidation reaches every page): the settings, the overview (its one poll is the shell's, every five
 * minutes: a few indexed D1 reads) and the live webhook targets (one page of at most 100: a personal service has a few).
 */
import { api } from './client';

export const settingsQuery = { queryKey: ['settings'], queryFn: () => api.getSettings({ name: 'settings' }) } as const;
export const overviewQuery = {
  queryKey: ['overview'],
  queryFn: () => api.getOverview({ name: 'overview' }),
  staleTime: 300_000,
} as const;
export const endpointsQuery = {
  queryKey: ['endpoints'],
  queryFn: async () => (await api.listEndpoints({ pageSize: 100 })).endpoints,
} as const;
/** Which messages a page of the inbox shows, as the list and its notes are both asked for them. */
export interface LetterPage {
  readonly filter: string;
  readonly pageToken: string;
}
const LETTERS = 100;
export const lettersQuery = (page: LetterPage) => ({
  queryKey: ['messages', page],
  queryFn: () => api.listMessages({ ...page, pageSize: LETTERS }),
});
/**
 * What Mailsort and Todofy know of a page's messages, or of one (their tier, their one sentence): each half says when
 * its app did not answer, so a failure of the whole read is shown as neither being known. It takes its time, so a page
 * asks for it beside its list and not after it.
 */
export const letterNotesQuery = (page: LetterPage) => ({
  queryKey: ['message-notes', page],
  queryFn: () => api.annotateMessagePage({ ...page, pageSize: LETTERS }),
  retry: false,
});
export const noteQuery = (name: string) => ({
  queryKey: ['message-notes', name],
  queryFn: () => api.annotateMessages({ names: [name] }),
  staleTime: 60_000,
  retry: false,
});
