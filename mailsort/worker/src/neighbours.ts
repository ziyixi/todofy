/**
 * Today's counts of the two apps beside mailsort, for the overview: Mail Hero's MailIntake entrypoint (the forwarded
 * copies it received, read and passed on) and Todofy's read-only Mail entry (their summaries and the daily report).
 * Both are asked at once, each for a few seconds at most, and nothing of theirs is stored; a neighbour that does not
 * answer is left out, never the overview broken.
 */
import type { MailIntakeService } from '@ziyixi/proto/mailhero/intake/v1/intake_wire';
import { createHttpClient } from '@ziyixi/proto/http-client';
import {
  type MailDigest,
  MailDigestSchema,
  type MailIntake,
  MailIntakeSchema,
} from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { create } from '@ziyixi/proto/protobuf';
import type { Timestamp } from '@ziyixi/proto/protobuf/wkt';
import { timestampDate } from '@ziyixi/proto/protobuf/wkt';
import { MailService } from '@ziyixi/proto/todofy/mail/v1/mail_service_pb';

/** The bindings (../../wrangler.toml); a deployment or a test without one has no such count. */
export interface Neighbours {
  readonly INTAKE?: MailIntakeService;
  readonly MAIL?: { fetch(request: Request): Promise<Response> };
}

/** What answered in time. */
export interface NeighbourCounts {
  readonly intake?: MailIntake;
  readonly digest?: MailDigest;
}

/** How long a neighbour may take before the answer goes out without it. */
const NEIGHBOUR_MS = 3_000;

const soon = <T>(answer: Promise<T>): Promise<T | undefined> =>
  Promise.race([answer.catch(() => undefined), scheduler.wait(NEIGHBOUR_MS).then(() => undefined)]);

async function intakeSince(binding: MailIntakeService | undefined, start: Timestamp): Promise<MailIntake> {
  if (binding === undefined) throw new Error('unbound');
  const counted = await binding.countIntake({ start_time: timestampDate(start).toISOString() });
  return create(MailIntakeSchema, {
    receivedCount: counted.received_count,
    parsedCount: counted.parsed_count,
    parseFailedCount: counted.parse_failed_count,
    deliveredCount: counted.delivered_count,
    deliveryWaitingCount: counted.delivery_waiting_count,
    deliveryFailedCount: counted.delivery_failed_count,
  });
}

async function digestSince(binding: Neighbours['MAIL'], startTime: Timestamp): Promise<MailDigest> {
  if (binding === undefined) throw new Error('unbound');
  const mail = createHttpClient(MailService, (call) =>
    binding.fetch(new Request(`https://mail.internal${call.url}`, { method: call.httpMethod, redirect: 'manual' })),
  );
  const { receivedCount, summarizedCount, failedCount, convertedCount, summaryMedianSeconds, reportTime } =
    await mail.countMailItems({ startTime });
  return create(MailDigestSchema, {
    receivedCount,
    summarizedCount,
    failedCount,
    taskCount: convertedCount,
    ...(summaryMedianSeconds === undefined ? {} : { summaryMedianSeconds }),
    ...(reportTime === undefined ? {} : { reportTime }),
  });
}

export async function neighbourCounts(env: Neighbours, dayStart: Timestamp): Promise<NeighbourCounts> {
  const [intake, digest] = await Promise.all([
    soon(intakeSince(env.INTAKE, dayStart)),
    soon(digestSince(env.MAIL, dayStart)),
  ]);
  return { ...(intake === undefined ? {} : { intake }), ...(digest === undefined ? {} : { digest }) };
}
