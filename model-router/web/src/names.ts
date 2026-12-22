/** What the pages call an application or a model, instead of its technical name. */
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import { modelName, providerLabel } from './format';

/** The Router's callers with the names the owner knows, in the order their colours follow. */
const CALLER_NAMES: Readonly<Record<string, string>> = {
  'private-jobs': '私有批量任务',
  todofy: '邮件摘要',
  'private-app': '私有应用',
  mailsort: '邮件分拣',
  newsletter: '每日简报',
  console: '试运行',
};
export const CALLERS: readonly string[] = Object.keys(CALLER_NAMES);

/**
 * The names this repository does not know: Home gives them to the Worker, which checks them and writes them into the
 * page it serves (worker/src/caller-names.ts).
 */
const GIVEN = new Map(
  Object.entries(
    JSON.parse(document.querySelector<HTMLMetaElement>('meta[name="model-callers"]')?.content ?? '{}') as Readonly<
      Record<string, string>
    >,
  ),
);

export function callerLabel(caller: string | undefined): string {
  if (!caller) return '来源未提供';
  return GIVEN.get(caller) ?? CALLER_NAMES[caller] ?? caller;
}

/** A model's short name: Haiku 5.5, or Sol 6.2（订阅） for the one the subscription pays. */
export function modelShortName(id: string, models: readonly Model[]): string {
  const model = models.find((each) => each.id === id);
  const name = model?.display_name?.replace(/^Claude /, '') || modelName(id);
  return model?.provider === 'codex' ? `${name}（订阅）` : name;
}

/** The provider of a monthly limit, which files Google under the name of its models. */
export function providerName(key: string): string {
  return key === 'gemini' ? 'Google' : providerLabel(key);
}
