import { describe, expect, it, vi } from 'vitest';
import { failureName } from './drawings';

/** The page's names, read when it loads. */
async function named(callers?: Readonly<Record<string, string>>) {
  vi.resetModules();
  document.head.replaceChildren();
  if (callers !== undefined) {
    const meta = document.createElement('meta');
    meta.name = 'model-callers';
    meta.content = JSON.stringify(callers);
    document.head.append(meta);
  }
  return (await import('./names')).callerLabel;
}

describe('a caller’s name', () => {
  it('is the one its Worker was given, else the page’s own', async () => {
    const label = await named({ 'private-jobs': '甲应用' });
    expect([label('private-jobs'), label('private-app'), label('mailsort')]).toEqual([
      '甲应用',
      '私有应用',
      '邮件 › 分拣',
    ]);
  });

  it('is the page’s own when Home did not answer, and the ID for one it does not know', async () => {
    const label = await named();
    expect([label('private-jobs'), label('someone'), label(undefined)]).toEqual([
      '私有批量任务',
      'someone',
      '来源未提供',
    ]);
  });
});

it('says in words why a call failed, for every reason the Router names', () => {
  // proto/modelrouter/inference/v1/inference.proto, ModelError.reason, and the callers' own stops (budget.ts).
  const reasons = `MODEL_AUTH MODEL_NOT_CONFIGURED MODEL_NOT_ALLOWED MODEL_SPEND_LIMIT MODEL_INVALID_REQUEST
    MODEL_INVALID_ANSWER MODEL_REFUSED MODEL_OUTPUT_LIMIT MODEL_UNSUPPORTED_TOOL MODEL_TIMEOUT MODEL_CANCELLED
    MODEL_QUOTA MODEL_RATE_LIMIT MODEL_UNAVAILABLE MODEL_BUSY MODEL_MAINTENANCE MODEL_STORAGE_UNAVAILABLE
    MODEL_EXECUTOR_UNAVAILABLE MODEL_EXECUTOR_INTERRUPTED MODEL_EXECUTOR_INVALID_RESPONSE MODEL_EXECUTOR_REFUSED
    MODEL_CLEANUP_PENDING MODEL_INTERNAL MODEL_NOT_FOUND MODEL_CAPABILITY_UNSUPPORTED MODEL_METHOD_UNSUPPORTED
    CALLER_NOT_CONFIGURED CALLER_SPEND_LIMIT CALLER_INFLIGHT_LIMIT CALLER_YIELDED`.split(/\s+/);
  expect(reasons.filter((reason) => failureName(reason) === reason)).toEqual([]);
  expect(failureName('MODEL_REFUSED')).toBe('模型拒绝回答这次的内容');
  expect(failureName('MODEL_NEW')).toBe('MODEL_NEW');
});
