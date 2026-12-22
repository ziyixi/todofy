/** The overview while the two apps beside mailsort fail: it answers in time, with what the others counted. */
import { MailsortUiService } from '@ziyixi/proto/mailsort/ui/v2/mailsort_ui_service_pb';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { MailService } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';
import { blackhole, expect, expectCall, onCall, reply, serviceTest } from '@ziyixi/service-test';
import { mailbox } from './gmail.ts';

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
  const summary = await service
    .client(MailsortUiService)
    .summarizeMail({ dayStartTime: timestampFromMs(Date.now() - 60_000) }, { signal: AbortSignal.timeout(5000) });
  expect(summary.intake).toMatchObject({ receivedCount: 3, deliveredCount: 2 });
  expect(summary.digest).toBeUndefined();
});
