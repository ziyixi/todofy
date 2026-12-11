/**
 * The owner API's settings (GetSettings, UpdateSettings; api.ts): the message, the models Model Router offers, and an
 * update_mask applied field by field to the settings stored now.
 */
import { createModelClient, type Model } from '@ziyixi/model-router-client';
import { ClassificationProvider, SettingsSchema, type Settings } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { create } from '@ziyixi/proto/protobuf';
import type { ApiContext } from './api.ts';
import { configurationCode } from './classification-model.ts';
import {
  CLASSIFICATION_EFFORT,
  CLAUDE_MODEL,
  CODEX_MODEL,
  classificationProvider,
  classifierEffort,
  classifierModel,
} from './classifier-config.ts';
import { modelRouterBinding } from './env.ts';
import { DAILY_WRITE_LIMIT_MAX, RUN_WRITE_LIMIT_MAX } from './limits.ts';
import { MODES, modeName } from './model.ts';
import { bad, sortError } from './reasons.ts';
import {
  CLASSIFICATION_INTERVAL_MINUTES,
  effectiveMode,
  readSettings,
  writeSettings,
  type ClassificationProviderName,
  type SettingsValue,
} from './settings.ts';

export const CLASSIFICATION_PROVIDERS: Readonly<Record<ClassificationProviderName, ClassificationProvider>> = {
  claude: ClassificationProvider.CLAUDE,
  codex: ClassificationProvider.CODEX,
  openai: ClassificationProvider.OPENAI,
  google: ClassificationProvider.GOOGLE,
};
const PROVIDER_NAMES: readonly ClassificationProviderName[] = ['claude', 'codex', 'openai', 'google'];

export async function classificationModels(env: ApiContext['env']): Promise<Model[]> {
  const binding = modelRouterBinding(env);
  if (!binding) return [];
  const { models } = await createModelClient(binding).listModels({});
  return models.filter((model) => model.kind === 'text' && classificationProvider(model.provider) !== null);
}

export function settingsMessage(ctx: ApiContext, value: SettingsValue): Settings {
  return create(SettingsSchema, {
    name: 'settings',
    mode: MODES[value.mode],
    classificationProvider: CLASSIFICATION_PROVIDERS[value.classificationProvider],
    classificationModel: classifierModel(value),
    classificationEffort: classifierEffort(value),
    classificationIntervalMinutes: value.classificationIntervalMinutes,
    effectiveMode: MODES[effectiveMode(value, ctx.ceiling)],
    runWriteLimit: value.runWriteLimit,
    dailyWriteLimit: value.dailyWriteLimit,
    etag: value.etag,
  });
}

function invalid(): never {
  throw sortError('INVALID_SETTINGS');
}

function integer(value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) invalid();
  return value;
}

type Draft = Omit<SettingsValue, 'etag'>;

/**
 * A provider chosen by itself: Claude or Codex with its default model and effort. With a model selected in the same
 * update (`selecting`), any provider; the model's own then decides (selectModel).
 */
function withProvider(next: Draft, value: ClassificationProvider, selecting: boolean): Draft {
  const provider = PROVIDER_NAMES.find((name) => CLASSIFICATION_PROVIDERS[name] === value);
  if (provider === undefined || (!selecting && provider !== 'claude' && provider !== 'codex')) invalid();
  return {
    ...next,
    classificationProvider: provider,
    ...(selecting
      ? {}
      : {
          classificationModel: provider === 'claude' ? CLAUDE_MODEL : CODEX_MODEL,
          classificationEffort: CLASSIFICATION_EFFORT,
        }),
  };
}

/** What each field of an update_mask does to the settings; `selecting`: the update also selects a model. */
const FIELDS = new Map<string, (next: Draft, input: Settings, selecting: boolean) => Draft>([
  ['mode', (next, input) => ({ ...next, mode: modeName(input.mode) ?? invalid() })],
  ['classification_provider', (next, input, selecting) => withProvider(next, input.classificationProvider, selecting)],
  ['classification_model', (next, input) => ({ ...next, classificationModel: input.classificationModel })],
  ['classification_effort', (next, input) => ({ ...next, classificationEffort: input.classificationEffort })],
  [
    'run_write_limit',
    (next, input) => ({ ...next, runWriteLimit: integer(input.runWriteLimit, 1, RUN_WRITE_LIMIT_MAX) }),
  ],
  [
    'classification_interval_minutes',
    (next, input) => {
      if (!CLASSIFICATION_INTERVAL_MINUTES.includes(input.classificationIntervalMinutes)) invalid();
      return { ...next, classificationIntervalMinutes: input.classificationIntervalMinutes };
    },
  ],
  [
    'daily_write_limit',
    (next, input) => ({ ...next, dailyWriteLimit: integer(input.dailyWriteLimit, 1, DAILY_WRITE_LIMIT_MAX) }),
  ],
]);
/** Retired fields an older UI may still name: accepted and ignored. */
const IGNORED_FIELDS = ['name', 'etag', 'effective_mode', 'breaker_tripped', 'breaker_reason', 'daily_neuron_budget'];

/**
 * The model the update selects, one Model Router has configured, with its provider and an effort it supports: the
 * requested one, else for a newly chosen model the default effort when it has it, else its first.
 */
function selectModel(next: Draft, input: Settings, paths: readonly string[], models: readonly Model[]): Draft {
  const id = paths.includes('classification_model') ? input.classificationModel : classifierModel(next);
  const selected = models.find((model) => model.id === id && model.configured);
  const provider = selected === undefined ? null : classificationProvider(selected.provider);
  if (selected === undefined || provider === null) invalid();
  let effort = classifierEffort(next);
  if (paths.includes('classification_model'))
    effort = selected.efforts.includes(CLASSIFICATION_EFFORT) ? CLASSIFICATION_EFFORT : (selected.efforts[0] ?? '');
  if (paths.includes('classification_effort')) effort = input.classificationEffort;
  if (selected.efforts.length ? !selected.efforts.includes(effort) : effort !== '') invalid();
  return { ...next, classificationProvider: provider, classificationModel: selected.id, classificationEffort: effort };
}

/**
 * UpdateSettings' change, run inside its request-log transaction: the update_mask's fields applied to the settings
 * stored now (`models`: Model Router's, when it selects a model), then saved. A new provider, model or effort is tried
 * at once, as is any save after a configuration failure.
 */
export function updateSettings(
  ctx: ApiContext,
  input: Settings,
  paths: readonly string[],
  models: readonly Model[],
): Settings {
  const current = readSettings(ctx.store);
  if (input.etag !== '' && input.etag !== current.etag)
    throw sortError('ETAG_MISMATCH', [{ schema: SettingsSchema, message: settingsMessage(ctx, current) }]);
  const selecting = paths.includes('classification_model') || paths.includes('classification_effort');
  let next: Draft = { ...current };
  for (const path of paths) {
    const apply = FIELDS.get(path);
    if (apply !== undefined) next = apply(next, input, selecting);
    else if (!IGNORED_FIELDS.includes(path)) bad('update_mask names an unknown field');
  }
  if (selecting) next = selectModel(next, input, paths, models);
  if (
    next.classificationProvider !== current.classificationProvider ||
    classifierModel(next) !== classifierModel(current) ||
    classifierEffort(next) !== classifierEffort(current)
  ) {
    ctx.store.setMeta('next_model_at', String(ctx.now));
    ctx.store.run('UPDATE pending SET not_before = ? WHERE deferred > 0', ctx.now);
    // The other provider's outages say nothing about this one's: its deferral backoff starts over.
    ctx.store.deleteMeta('model_deferrals');
  }
  const saved = writeSettings(ctx.store, next, ctx.now);
  // A configuration failure waits an hour; any save may be its fix, so the next pass tries again at once.
  if (configurationCode(ctx.store.getMeta(`${saved.classificationProvider}_error`) ?? ''))
    ctx.store.setMeta('next_model_at', String(ctx.now));
  return settingsMessage(ctx, saved);
}
