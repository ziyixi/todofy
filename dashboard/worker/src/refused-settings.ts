/**
 * Which pushed settings another service refuses, and why: its status only counts them (`setting_refused`), its
 * common.settings.v1 ListSettings names each with the version and the reason. Home asks at most one service a tick
 * (SETTINGS_CALLS_PER_TICK) and only while the signal stands; the answer becomes the ids of the item, so whoever takes
 * the item need not read that service's log.
 */
import { ListSettingsResponseSchema } from '@ziyixi/proto/common/settings/v1/settings_pb';
import type * as wire from '@ziyixi/proto/common/settings/v1/settings_wire';
import type { OpsStatus } from '@ziyixi/proto/ops/v1/ops_wire';
import type { InboxCondition } from './items/project.ts';
import { LIST_MAX } from './items/schema.ts';
import { callOps, conform, missing, OPS_APPS, opsBinding, type Bindings } from './ops-client.ts';
import type { OpsApp } from './api-types.ts';
import { refusalIds, SETTING_REFUSED_CODE } from './settings.ts';

/** The document `refused_settings`: what each service answered while its signal stood. */
export type RefusedDoc = Partial<Record<OpsApp, Refused>>;
interface Refused {
  readonly read_at: number;
  /** The reason under the setting's id, and the refused commit under `<id>_revision`. */
  readonly ids: Readonly<Record<string, string>>;
}

interface SettingsBinding {
  listSettings(request: wire.ListSettingsRequest): Promise<unknown>;
}

function idsOf({ settings = [] }: wire.ListSettingsResponse): Record<string, string> {
  const named = settings.flatMap(({ name = '', refusal }) =>
    refusal
      ? Object.entries(
          refusalIds(name.slice('settings/'.length), refusal.reason ?? 'invalid', refusal.version?.revision),
        )
      : [],
  );
  return Object.fromEntries(named.slice(0, LIST_MAX));
}

/** The document after this tick: the services whose signal stands, the one read longest ago asked again. */
export async function pollRefused(
  env: Bindings,
  statuses: Readonly<Record<OpsApp, OpsStatus | null>>,
  previous: RefusedDoc,
  now: number,
): Promise<RefusedDoc> {
  const refusing = OPS_APPS.filter((app) =>
    statuses[app]?.signals.some(({ code }) => code === SETTING_REFUSED_CODE),
  ).sort((a, b) => (previous[a]?.read_at ?? 0) - (previous[b]?.read_at ?? 0));
  const [next] = refusing;
  if (next === undefined) return {};
  const answer = await callOps(
    () => (opsBinding(env, next) as Partial<SettingsBinding> | undefined)?.listSettings?.({}) ?? missing(),
    (value) => conform(ListSettingsResponseSchema, value),
  );
  const ids = answer.ok ? idsOf(answer.value) : (previous[next]?.ids ?? {});
  return {
    ...Object.fromEntries(refusing.flatMap((app) => (previous[app] ? [[app, previous[app]]] : []))),
    [next]: { read_at: now, ids },
  };
}

/** The conditions, a service's `setting_refused` with what the document says of it. */
export function withRefusedIds(conditions: readonly InboxCondition[], refused: RefusedDoc): InboxCondition[] {
  return conditions.map((condition) => {
    const ids = condition.code === SETTING_REFUSED_CODE ? refused[condition.source as OpsApp]?.ids : undefined;
    return ids ? { ...condition, ids } : condition;
  });
}
