/** What a service answers of its settings: common.settings.v1's list, and what its status says of refused ones. */
import {
  ListSettingsResponseSchema,
  SettingsService,
  type SettingSchema,
} from '@ziyixi/proto/common/settings/v1/settings_pb';
import type * as wire from '@ziyixi/proto/common/settings/v1/settings_wire';
import { decodePageToken, encodePageToken, PageTokenError } from '@ziyixi/proto/page-token';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { fromWireArguments, toWire } from '@ziyixi/proto/wire-json';
import type { Published, PushedSetting } from './setting.ts';

const PAGE = 50;

type Held = Pick<PushedSetting<unknown>, 'id' | 'active' | 'refusal' | 'checkedMs'>;
type Setting = Held & Pick<PushedSetting<unknown>, 'current'>;

function versionOf({ revision, publishedMs }: Published) {
  // The value a new database starts with names no commit.
  return { ...(revision && { revision }), publishTime: timestampFromMs(publishedMs) };
}

function settingOf({ id, active, refusal, checkedMs }: Held) {
  return {
    name: `settings/${id}`,
    ...(active && { active: versionOf(active) }),
    ...(refusal && {
      refusal: {
        version: versionOf(refusal.version),
        reason: refusal.reason,
        refuseTime: timestampFromMs(refusal.sinceMs),
      },
    }),
    ...(checkedMs !== null && { checkTime: timestampFromMs(checkedMs) }),
  } satisfies MessageInitShape<typeof SettingSchema>;
}

/** SettingsService.ListSettings over a service binding: the arguments of the call, and what the service uses now. */
export async function listSettings(
  args: readonly unknown[],
  settings: readonly Setting[],
): Promise<wire.ListSettingsResponse> {
  const request = fromWireArguments(SettingsService.method.listSettings, args);
  const after = request.pageToken ? decodePageToken(request.pageToken, {}) : '';
  if (typeof after !== 'string') throw new PageTokenError('not a cursor of this list');
  const rest = settings.filter(({ id }) => id > after).sort((a, b) => (a.id < b.id ? -1 : 1));
  const page = rest.slice(0, request.pageSize > 0 ? Math.min(request.pageSize, PAGE) : PAGE);
  const last = page.at(-1);
  await Promise.all(page.map((setting) => setting.current()));
  return toWire(
    ListSettingsResponseSchema,
    create(ListSettingsResponseSchema, {
      settings: page.map(settingOf),
      ...(last && rest.length > page.length && { nextPageToken: encodePageToken(last.id, {}) }),
    }),
  );
}

export interface Refusals {
  readonly count: number;
  /** When the oldest of the refused versions was published, which every instance of the service answers alike. */
  readonly sinceMs: number;
}

/** The refused settings of a service, null when there are none: its status names them as the signal `setting_refused`. */
export function refusedSettings(settings: readonly Held[]): Refusals | null {
  const since = settings.flatMap(({ refusal }) => (refusal ? [refusal.version.publishedMs] : []));
  return since.length > 0 ? { count: since.length, sinceMs: Math.min(...since) } : null;
}
