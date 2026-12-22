/**
 * Personal MCP's AssistantRecords entrypoint (assistant.records.v1): the assistant's schedule registry and the owner's
 * agreements, for the pages 定时任务 and 约定 (docs/design.md "The assistant's records"). Each request of a page is one
 * call, read with the contract's rules (`conform`: what a newer Personal MCP adds is left out, a state this build does
 * not know is kept); nothing is kept here, so neither is in HomeState or in its backup, and no tick reads them.
 */
import {
  ReadAgreementsResponseSchema,
  ReadSchedulesResponseSchema,
} from '@ziyixi/proto/assistant/records/v1/records_service_pb';
import type {
  ReadAgreementsResponse,
  ReadSchedulesResponse,
} from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import type { AssistantRecordsEntrypoint, Env } from './env.ts';
import { callOps, conform, OPS_TIMEOUT_MS, type Conformer, type OpsCall } from './ops-client.ts';

/** The most an answer may hold: 40 tasks with 28 days of runs, or 300 agreements with their versions, fit well below. */
const RECORDS_MAX_CHARS = 2 * 1024 * 1024;

function call<T>(
  env: Env,
  read: (records: Service<AssistantRecordsEntrypoint>) => PromiseLike<unknown>,
  guard: Conformer<T>,
): Promise<OpsCall<T>> {
  const records = env.ASSISTANT_RECORDS;
  return callOps(
    () => (records === undefined ? Promise.reject(new Error('unavailable')) : read(records)),
    guard,
    OPS_TIMEOUT_MS,
    [],
    RECORDS_MAX_CHARS,
  );
}

export function readSchedules(env: Env): Promise<OpsCall<ReadSchedulesResponse>> {
  return call(
    env,
    (records) => records.readSchedules({}),
    (value) => conform(ReadSchedulesResponseSchema, value),
  );
}

export function readAgreements(env: Env): Promise<OpsCall<ReadAgreementsResponse>> {
  return call(
    env,
    (records) => records.readAgreements({}),
    (value) => conform(ReadAgreementsResponseSchema, value),
  );
}
