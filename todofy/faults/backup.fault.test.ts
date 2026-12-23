/** The core's daily backup and its second copy, whatever fails: the tests of every app that has one. */
import { expect, untilUtc } from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { CORE, modelWell, notesWell } from './core.ts';

backupFaults({
  others: (context) => {
    modelWell(context);
    notesWell(context);
  },
  asked: (service) => service.call(CORE, 'wake'),
  async fill(service) {
    // The host never backs up an empty ledger. Keep the two retry minutes clear of the daily 10:00 UTC job.
    await service.advanceClock(untilUtc('12:00'));
    for (let waited = 0; ; waited += 10) {
      const response = (await service.call(CORE, 'newsletter_auth_failure')) as { status: number };
      if (response.status !== 503 || waited >= 70) {
        expect(response.status).toBe(401);
        return;
      }
      await service.advanceClock(10 * 60_000);
    }
  },
});
