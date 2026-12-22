/** The owner API (proto/api/ui/v1) on this origin: Access cookies, JSON mutations with the CSRF header. */
import { askingAlways } from '@ziyixi/offline-shell/quick';
import { newRequestId, sameOriginSend, withApiErrors, withRetry } from '@ziyixi/owner-client';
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

/** Makes the program; a transient failure is repeated once with the same request ID, which makes no second one. */
export function createProgram(program: Draft): Promise<Program> {
  const requestId = newRequestId();
  return withRetry(() => api.createProgram({ program, requestId }));
}

export const changeProgram = (name: string, program: Draft): Promise<Program> =>
  api.updateProgram({ program: { name, ...program }, updateMask: { paths: ['title', 'grant'] } });

export const stopProgram = (name: string, stopped: boolean): Promise<Program> =>
  api.updateProgram({ program: { name, stopped }, updateMask: { paths: ['stopped'] } });

export const rotateKey = (name: string): Promise<Program> => api.rotateProgramKey({ name });

export async function deleteProgram(name: string): Promise<void> {
  await api.deleteProgram({ name });
}
