/**
 * Who calls the API: every revision says who made it, and the use counts say who reads. The page is the owner. Another
 * Worker, which only a service binding lets in, names the assistant it calls for in `x-assistant`; without a name that
 * is one, it is `unnamed`. MemoryState believes only the header this module sets.
 */
export const OWNER = 'owner';
/** A scheduled run, which reads for whoever it runs for. */
export const SCHEDULE = 'schedule';
export const UNNAMED = 'unnamed';
/** What another Worker names the assistant in. */
export const ASSISTANT_HEADER = 'x-assistant';
const CALLER_HEADER = 'x-memory-caller';

/** The assistant a request of another Worker names. It cannot pass as the owner. */
export function assistantOf(request: Request): string {
  const name = request.headers.get(ASSISTANT_HEADER) ?? '';
  return /^[a-z][a-z0-9-]{0,31}$/.test(name) && name !== OWNER && name !== SCHEDULE ? name : UNNAMED;
}

/** The request as the object gets it. */
export function calledBy(caller: string, request: Request): Request {
  const headers = new Headers(request.headers);
  headers.delete(ASSISTANT_HEADER);
  headers.set(CALLER_HEADER, caller);
  return new Request(request, { headers });
}

export const callerOf = (request: Request): string => request.headers.get(CALLER_HEADER) ?? UNNAMED;
