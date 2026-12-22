import { RpcStatusError } from '@ziyixi/proto/http-client';
import { words } from './i18n';
import type { Language } from './model';

/** A failure whose message is written for the page, which shows it as it is. */
export class PlanningError extends Error {}

/**
 * What Plan and Focus say of a failed read or write. An old etag has words of its own, because the page reads again
 * after every failed write; any other failure is the host's to describe.
 */
export function failureText(failure: unknown, language: Language, describeError: (failure: unknown) => string): string {
  if (failure instanceof PlanningError) return failure.message;
  if (failure instanceof RpcStatusError && failure.status.reason === 'ETAG_MISMATCH')
    return words(language).changedElsewhere;
  return describeError(failure);
}
