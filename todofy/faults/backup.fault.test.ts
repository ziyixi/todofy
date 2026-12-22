/** The core's daily backup and its second copy, whatever fails: the tests of every app that has one. */
import { backupFaults } from '@ziyixi/service-test/backup';
import { CORE, modelWell, notesWell } from './core.ts';

backupFaults({
  others: (context) => {
    modelWell(context);
    notesWell(context);
  },
  asked: (service) => service.call(CORE, 'wake'),
});
