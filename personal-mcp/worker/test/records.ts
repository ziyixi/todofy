/** The assistant's records over one test storage, as the store builds them (src/store.ts). */
import { AgreementStore } from '../src/agreements.ts';
import { AssistantStore } from '../src/assistants.ts';
import type { AssistantRecordStores } from '../src/schedule-tools.ts';
import { ScheduleStore } from '../src/schedules.ts';
import { TaskTextStore } from '../src/task-texts.ts';
import { TrialStore } from '../src/trials.ts';
import { createTestWorkStorage } from './harness.ts';

export function createTestRecords(): AssistantRecordStores {
  const storage = createTestWorkStorage();
  return {
    schedules: new ScheduleStore(storage),
    agreements: new AgreementStore(storage),
    assistants: new AssistantStore(storage),
    texts: new TaskTextStore(storage),
    trials: new TrialStore(storage),
  };
}

/** The binding of the memory app, which answers a run with `reply`. */
export function remembering(reply: (request: Request) => Response): { ASSISTANT_MEMORY: Fetcher } {
  const fetch = async (request: Request) => {
    await Promise.resolve();
    return reply(request);
  };
  return { ASSISTANT_MEMORY: { fetch } as unknown as Fetcher };
}
