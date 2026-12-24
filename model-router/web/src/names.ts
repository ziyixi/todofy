/** What the pages call an application or a model, instead of its technical name. */
import type { Model } from '@ziyixi/proto/modelrouter/inference/v1/inference_wire';
import { appName } from '@ziyixi/ui-shell';
import { modelName, providerLabel } from './format';

/** The Router's callers with the names the owner knows (an app's is the switcher's), in the order their colours follow. */
const CALLER_NAMES: Readonly<Record<string, string>> = {
  'private-jobs': '私有批量任务',
  todofy: appName('todofy'),
  'private-app': '私有应用',
  mailsort: appName('mailsort'),
  newsletter: appName('newsletter-console'),
  books: appName('books'),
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

/** What the applications of this repository ask a model for; `<app>.<feature>` as the caller names it. */
const FEATURE_NAMES: Readonly<Record<string, string>> = {
  'books.read-page': '认出扫描书的一页',
  'mailsort.classify': '给邮件分级',
  'newsletter.discovery': '给简报搜集线索',
  'newsletter.repair-reviewer': '再审改过的稿子',
  'newsletter.repair-writer': '按审稿意见改稿',
  'newsletter.reviewer': '审简报的稿子',
  'newsletter.selection': '给简报选题',
  'newsletter.writer': '写简报的稿子',
  'todofy.daily-picks': '每天挑出要看的邮件',
  'todofy.daily-summary': '写每天的总结',
  'todofy.mail-summary': '写一封邮件的摘要',
};

/** A feature's name; one without a name here keeps the caller's, without the application in front. */
export function featureLabel(feature: string): string {
  if (!feature) return '没写用途';
  return FEATURE_NAMES[feature] ?? feature.slice(feature.indexOf('.') + 1);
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
