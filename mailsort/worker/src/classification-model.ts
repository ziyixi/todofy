/** Mailsort's one model call: the feature ../ai/classify.prompt declares, and what only Mailsort can check. */
import { AiError, ask, type Answer, type ModelBinding, type OutputOf } from '@ziyixi/ai-kit';
import { Code } from '@ziyixi/proto/rpc-status';
import { classify } from '../ai/classify.ts';
import { classifierEffort, classifierModel } from './classifier-config.ts';
import type { ClassificationProviderName, SettingsValue } from './settings.ts';
import { DRAIN_MAX } from './limits.ts';

export interface ClassificationEmail {
  readonly id: string;
  readonly subject: string;
  readonly sender: string;
  readonly received_at: string;
  readonly evaluated_at: string;
  readonly time_zone: string;
  readonly body: string;
  readonly body_truncated: boolean;
  /** Only on a spam-rescue mail: Gmail put it in Spam (the prompt says what that means). */
  readonly gmail_spam?: true;
}
export type ClassificationItem = OutputOf<typeof classify>['items'][number];
export type ClassificationAnswer = Answer<typeof classify>;

/** Whether a stored safe code is a configuration failure the owner can fix (a spend limit waits for Model Router's budget). */
export function configurationCode(code: string): boolean {
  return /^(claude|codex|openai|google)_(auth|not_configured|not_allowed)$/.test(code);
}

/** Every mail of the batch answered once, each with a reason of at most 1000 characters. */
export function coversBatch(items: readonly ClassificationItem[], ids: ReadonlySet<string>): boolean {
  const answered = new Set(items.map((item) => item.id));
  return (
    items.length === ids.size &&
    answered.size === ids.size &&
    items.every(({ id, reason }) => ids.has(id) && reason.trim() !== '' && reason.length <= 1000)
  );
}

export async function classifyEmails(
  binding: ModelBinding | undefined,
  provider: ClassificationProviderName,
  emails: readonly ClassificationEmail[],
  prompt: { readonly basePrompt: string; readonly personalRules: string },
  selection: Partial<Pick<SettingsValue, 'classificationModel' | 'classificationEffort'>> = {},
): Promise<ClassificationAnswer> {
  const ids = new Set(emails.map((email) => email.id));
  // A broken local batch or an empty saved base prompt: held like configuration, never charged to the mail.
  if (!ids.size || ids.size > DRAIN_MAX || ids.size !== emails.length || ids.has('') || !prompt.basePrompt.trim())
    throw new AiError('MODEL_INVALID_ANSWER', Code.UNKNOWN, { kind: 'configuration' });
  return ask(binding, classify, {
    vars: { batch: { emails }, spam: emails.some((email) => email.gmail_spam === true) },
    replace: { base: prompt.basePrompt, rules: prompt.personalRules },
    model: classifierModel({ classificationProvider: provider, ...selection }),
    effort: classifierEffort(selection),
    accept: ({ items }) => coversBatch(items, ids),
  });
}
