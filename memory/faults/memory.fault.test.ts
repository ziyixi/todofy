/** The memory while Home, Access, Storage, R2 or the machine fails: the production bundle. Every memory is invented. */
import { MemoryUiService } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import {
  blackhole,
  crash,
  expect,
  expectCall,
  fail,
  reply,
  serviceTest,
  waitFor,
  type RunningService,
} from '@ziyixi/service-test';
import { backupFaults, pastFirstHour } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { reported, statusFaults } from '@ziyixi/service-test/status';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const page = (service: RunningService) => service.client(MemoryUiService);
const assistant = (service: RunningService) =>
  service.client(MemoryUiService, {
    binding: { entrypoint: 'MemoryUiApi', props: { access: 'read-write' } },
    headers: { 'x-assistant': 'synthetic' },
  });

/** Saves one memory. A new object opens once it knows that there is no backup of itself, or after an hour. */
async function remember(service: RunningService, memoryId = 'lamp'): Promise<void> {
  const save = () =>
    waitFor(() => page(service).saveMemory({ memoryId, summary: `An invented ${memoryId}`, topic: '家里' }), {
      timeout: 3000,
    });
  try {
    await save();
  } catch {
    await service.advanceClock(1.1 * HOUR);
    await save();
  }
}

const remembered = async (service: RunningService): Promise<string> => (await page(service).recallMemories({})).list;

serviceTest('remembers and answers while Storage and R2 fail', async ({ binding, start }) => {
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(fail('PERMISSION_DENIED'));
  const service = await start();
  await remember(service);
  expectCall(binding('BACKUPS')).willRepeatedly(fail());
  await service.advanceClock(48 * HOUR);
  await remember(service, 'door');
  expect(await remembered(service)).toContain('- lamp: ');
});

serviceTest('does not pass for empty while Storage has no Dropbox yet, for a week', async ({ binding, start }) => {
  expectCall(binding('BACKUP_COPIES')).willRepeatedly(fail('NOT_CONFIGURED'));
  const service = await start();
  await expect(remembered(service)).rejects.toThrow();
  await pastFirstHour(service);
  await expect(remembered(service)).rejects.toThrow();
  await service.advanceClock(6 * 24 * HOUR);
  await expect(remembered(service)).rejects.toThrow();
  await service.advanceClock(24 * HOUR);
  expect(await waitFor(() => remembered(service))).toBe('');
});

serviceTest('keeps what it was told when the machine dies during the backup', async ({ binding, start }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
  const service = await start();
  await remember(service);
  expectCall(binding('BACKUPS'), { method: 'put', key: /manifest\.json$/ }).willOnce(crash());
  await service.advanceClock(24 * HOUR);
  await service.crashed();
  await service.restart();
  expect(await remembered(service)).toContain('- lamp: ');
});

serviceTest('shows its page while Home does not say which private apps there are', async ({ binding, start }) => {
  expectCall(binding('SHELL')).willRepeatedly(blackhole());
  const answer = await (await start({ timeScale: 0.1 })).fetch('/', { signal: AbortSignal.timeout(5000) });
  expect(await answer.text()).toContain('<title>记忆</title>');
});

serviceTest('refuses a change that does not come from its own page', async ({ start }) => {
  const service = await start();
  expect((await service.fetch('/api/v1/memories:saveMemory', { method: 'POST', body: '{}' })).status).toBe(403);
});

serviceTest(
  'reports memory_unread when no assistant has read the memory for days, until one does',
  async ({ binding, start }) => {
    fakeBackupCopies(binding('BACKUP_COPIES'));
    const service = await start();
    await remember(service);
    expect(await reported(service)).not.toContain('memory_unread');
    await assistant(service).recallMemories({});
    expect(await reported(service)).not.toContain('memory_unread');
    await service.advanceClock(2 * DAY);
    expect(await reported(service)).not.toContain('memory_unread');
    await service.advanceClock(3 * DAY);
    expect(await reported(service)).toContain('memory_unread');
    await page(service).recallMemories({});
    expect(await reported(service)).toContain('memory_unread');
    await assistant(service).recallMemories({});
    expect(await reported(service)).not.toContain('memory_unread');
  },
);

backupFaults({ fill: remember });
loginFaults('https://memory.ziyixi.science/', ({ binding }) => {
  expectCall(binding('SHELL')).willRepeatedly(reply([]));
});
statusFaults('memory', [], ({ binding }) => {
  fakeBackupCopies(binding('BACKUP_COPIES'));
});
