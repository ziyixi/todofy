/** The named entrypoint `MailIntake` (proto/mailhero/intake/v1): Mail Hero's counts for the 邮件 suite's overview, which
 * Mailsort reads through a service binding (`service = "mail-hero"`, `entrypoint = "MailIntake"`). No public route leads
 * here, it changes nothing, and the logic is in mail-intake.ts. */
import { WorkerEntrypoint } from 'cloudflare:workers';
import type * as wire from '@ziyixi/proto/mailhero/intake/v1/intake_wire';
import { withDependencies } from './dependencies.ts';
import { mailIntake } from './mail-intake.ts';
import type { Env } from './types.ts';

export class MailIntake extends WorkerEntrypoint<Env> implements wire.MailIntakeService {
  countIntake(input: wire.CountIntakeRequest): Promise<wire.CountIntakeResponse> {
    return mailIntake(withDependencies(this.env), input, Date.now());
  }
}
