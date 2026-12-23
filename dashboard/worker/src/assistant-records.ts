/**
 * Personal MCP's AssistantRecords entrypoint (assistant.records.v1): the assistant's schedule registry, for the page
 * 定时任务 (docs/design.md "The assistant's records"). Each request of the page is one call, read with the contract's
 * rules (`conform`: what a newer Personal MCP adds is left out, a state this build does not know is kept); nothing is
 * kept here, so it is not in HomeState or in its backup, and no tick reads it.
 */
import {
  ReadSchedulesResponseSchema,
  ReadScheduleTextResponseSchema,
} from '@ziyixi/proto/assistant/records/v1/records_service_pb';
import type { ReadSchedulesResponse } from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import type { Env } from './env.ts';
import { callOps, conform, OPS_TIMEOUT_MS, type OpsCall } from './ops-client.ts';

/** The most an answer may hold: 40 tasks with 28 days of runs fit well below. */
const RECORDS_MAX_CHARS = 2 * 1024 * 1024;

export function readSchedules(env: Env): Promise<OpsCall<ReadSchedulesResponse>> {
  const records = env.ASSISTANT_RECORDS;
  return callOps(
    () => (records === undefined ? Promise.reject(new Error('unavailable')) : records.readSchedules({})),
    (value) => conform(ReadSchedulesResponseSchema, value),
    OPS_TIMEOUT_MS,
    [],
    RECORDS_MAX_CHARS,
  );
}

/** Keep the registry read free of task instructions. Check the reply against the exact task the owner opened. */
export function readScheduleText(env: Env, task: string) {
  const records = env.ASSISTANT_RECORDS;
  return callOps(
    () => (records === undefined ? Promise.reject(new Error('unavailable')) : records.readScheduleText({ task })),
    (value) => {
      const answer = conform(ReadScheduleTextResponseSchema, value);
      return answer?.task === task ? answer : null;
    },
    OPS_TIMEOUT_MS,
    [],
    64 * 1024,
  );
}
