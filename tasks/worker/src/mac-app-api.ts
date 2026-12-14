/**
 * TasksUiService's UpdateMacApp: the Mac app's report of the version it runs, checked here; the jobs object (jobs.ts,
 * mac-app.ts) keeps it beside the update feed's newest release and answers what it knows.
 */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { MacAppSchema, type MacApp, type UpdateMacAppRequest } from '@ziyixi/proto/tasks/ui/v1/tasks_ui_service_pb';
import type { Env } from './env.ts';
import { invalid } from './errors.ts';
import { JOBS_OBJECT } from './jobs.ts';
import { validReport, type MacAppState } from './mac-app.ts';

const NAME = 'macApp';
const MASK = ['version', 'build'];

export function macAppMessage(state: MacAppState): MacApp {
  return create(MacAppSchema, {
    name: NAME,
    version: state.version,
    build: state.build,
    reportTime: timestampFromMs(state.reported_at),
    feedVersion: state.feed?.version ?? '',
    feedBuild: state.feed?.build ?? 0,
    ...(state.feed ? { feedPublishTime: timestampFromMs(state.feed.published_at) } : {}),
  });
}

export async function updateMacApp(env: Env, input: UpdateMacAppRequest): Promise<MacApp> {
  const resource = input.macApp;
  if (resource?.name !== NAME) invalid();
  const paths = input.updateMask?.paths ?? [];
  if (paths.length !== MASK.length || !MASK.every((path) => paths.includes(path)))
    invalid('Report the version and the build together');
  const report = { version: resource.version, build: resource.build };
  if (!validReport(report)) invalid('A version is two to four numbers and a build 1 to 1,000,000,000');
  const jobs = env.JOBS.get(env.JOBS.idFromName(JOBS_OBJECT));
  return macAppMessage(await jobs.reportMacApp(report));
}
