/** The owner API (proto/api/ui/v1) on this origin: Access cookies, JSON mutations with the CSRF header. */
import { askingAlways } from '@ziyixi/offline-shell/quick';
import { sameOriginSend, withApiErrors, withRetry } from '@ziyixi/owner-client';
import { ApiUiService, type ListCallsResponse } from '@ziyixi/proto/api/ui/v1/api_ui_service_pb';
import type { Directory, Program } from '@ziyixi/proto/api/ui/v1/program_pb';
import { createHttpClient } from '@ziyixi/proto/http-client';
import type { Draft } from './grants.ts';

export { ApiError, errorMessage } from '@ziyixi/owner-client';

/** The page opens from the device; what programs may do is asked anew, and a new key is never kept there. */
const api = withApiErrors(createHttpClient(ApiUiService, askingAlways(sameOriginSend())));

export const getDirectory = (): Promise<Directory> => api.getDirectory({ name: 'directory' });

export const listPrograms = async (): Promise<Program[]> => (await api.listPrograms({})).programs;

/** A page of the calls: a program's, or everyone's for ''. */
export const listCalls = (program: string, pageToken: string): Promise<ListCallsResponse> =>
  api.listCalls({ program, pageToken });

export const changeProgram = (name: string, program: Draft): Promise<Program> =>
  api.updateProgram({ program: { name, ...program }, updateMask: { paths: ['title', 'grant'] } });

export const stopProgram = (name: string, stopped: boolean): Promise<Program> =>
  api.updateProgram({ program: { name, stopped }, updateMask: { paths: ['stopped'] } });

export const rotateKey = (name: string): Promise<Program> => api.rotateProgramKey({ name });

/**
 * Makes the program and answers it with its key. The same request ID makes no second one, and its answer has no key: the
 * one that had it was lost on the way. Nobody has that key, so another takes its place.
 */
export async function createProgram(program: Draft, requestId: string): Promise<Program> {
  const made = await withRetry(() => api.createProgram({ program, requestId }));
  if (made.key !== '') return made;
  await changeProgram(made.name, program);
  return rotateKey(made.name);
}

export async function deleteProgram(name: string): Promise<void> {
  await api.deleteProgram({ name });
}
