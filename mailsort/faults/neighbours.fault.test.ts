/** The overview while the two apps beside mailsort fail, with what the others counted, and the daily backup. */
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { MailService } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { blackhole, expect, expectCall, onCall, reply, serviceTest } from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { statusFaults } from '@ziyixi/service-test/status';
import { mailbox, readyMailbox } from './gmail.ts';

const COUNTED = {
  received_count: 3,
  parsed_count: 3,
  parse_failed_count: 0,
  delivered_count: 2,
  delivery_waiting_count: 1,
  delivery_failed_count: 0,
};

serviceTest('shows the overview without Todofy’s counts while Todofy is silent', async (context) => {
  mailbox(context);
  onCall(context.binding('INTAKE')).willByDefault(reply(COUNTED));
  expectCall(context.mock('todofy', MailService).countMailItems).willOnce(blackhole());
  const service = await context.start();
  const dayStartTime = { seconds: BigInt(Math.floor(Date.now() / 1000) - 60) };
  const asked = Date.now();
  const summary = await service.client(MailsortUiService).summarizeMail({ dayStartTime });
  expect(Date.now() - asked).toBeLessThan(5000);
  expect(summary.intake).toMatchObject({ receivedCount: 3, deliveredCount: 2 });
  expect(summary.digest).toBeUndefined();
});

loginFaults('/api/v2/labels', mailbox);
programsFaults(
  'MailsortUiApi',
  MailsortUiService,
  {
    ready: readyMailbox,
    read: (api) => api.listLabels({}),
    change: (api) => api.initializePriorities({ requestId: crypto.randomUUID() }),
  },
  mailbox,
);
statusFaults('mailsort', [], mailbox);
backupFaults({
  others: mailbox,
  ready: readyMailbox,
  fill: (service) => service.client(MailsortUiService).initializePriorities({ requestId: crypto.randomUUID() }),
});
