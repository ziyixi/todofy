/** One persisted pair of model routes, included in the normal D1 backup. */
import { create } from '@ziyixi/proto/protobuf';
import {
  GetModelSettingsResponseSchema,
  ModelSettingsSchema,
  type GetModelSettingsResponse,
  type ModelSettings,
  type UpdateModelSettingsRequest,
} from '@ziyixi/proto/todofy/ui/v1/todofy_ui_service_pb';
import { Reason, UiError } from '../core/owner-ui.ts';
import type { Env } from '../env.ts';
import { Claim, findAction } from './ledger.ts';
import { modelCatalog } from './model.ts';
import { nowS, sha256Text } from './util.ts';

const REPORT_FALLBACKS = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'] as const;
const EMAIL_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] as const;
const ALLOWED_FIELDS = new Set(['email_model', 'report_model']);

export function fallbackModels(selected: string, report = false): readonly string[] {
  const order: readonly string[] = report ? REPORT_FALLBACKS : EMAIL_FALLBACKS;
  return order.includes(selected) ? order.filter((item) => item !== selected) : [];
}

interface ModelSettingsRow {
  readonly email_model: string;
  readonly report_model: string;
  readonly version: number;
}

export async function getModelSettings(env: Env): Promise<ModelSettings> {
  const row = await env.DB.prepare(
    'SELECT email_model,report_model,version FROM model_settings WHERE id = 1',
  ).first<ModelSettingsRow>();
  if (row === null) {
    return create(ModelSettingsSchema, {
      name: 'modelSettings',
      emailModel: 'gemini-3.5-flash-lite',
      reportModel: 'gemini-3.8-flash',
      etag: '0',
    });
  }
  return create(ModelSettingsSchema, {
    name: 'modelSettings',
    emailModel: row.email_model,
    reportModel: row.report_model,
    etag: String(row.version),
  });
}

export async function catalogModelSettings(env: Env): Promise<GetModelSettingsResponse> {
  const models = await modelCatalog(env);
  return create(GetModelSettingsResponseSchema, {
    settings: await getModelSettings(env),
    models: [...models],
  });
}

export async function updateModelSettings(
  env: Env,
  owner: string,
  request: UpdateModelSettingsRequest,
): Promise<ModelSettings> {
  const desired = request.settings;
  if (desired === undefined || desired.name !== 'modelSettings') throw new UiError(Reason.BAD_REQUEST);
  const rawPaths = request.updateMask?.paths ?? [];
  const mask = new Set(rawPaths.length > 0 ? rawPaths : ['email_model', 'report_model']);
  if (mask.size === 0 || [...mask].some((field) => !ALLOWED_FIELDS.has(field))) {
    throw new UiError(Reason.BAD_REQUEST);
  }
  const digest = await sha256Text(
    JSON.stringify([desired.emailModel, desired.reportModel, request.etag, [...mask].sort()]),
  );
  const claim = await findAction(env.DB, owner, request.requestId, digest);
  if (claim.claim === Claim.CONFLICT) throw new UiError(Reason.BAD_REQUEST);
  if (claim.claim === Claim.REPLAY) return await getModelSettings(env);
  const current = await getModelSettings(env);
  if (request.etag !== current.etag) throw new UiError(Reason.ETAG_MISMATCH);
  const available = new Set(
    (await modelCatalog(env)).filter((item) => item.configured && item.kind === 'text').map((item) => item.id),
  );
  const email = mask.has('email_model') ? desired.emailModel : current.emailModel;
  const report = mask.has('report_model') ? desired.reportModel : current.reportModel;
  if (!available.has(email) || !available.has(report)) throw new UiError(Reason.BAD_REQUEST);
  const write =
    current.etag === '0'
      ? env.DB.prepare(
          'INSERT INTO model_settings (id,email_model,report_model,version) VALUES (1,?,?,1) ON CONFLICT DO NOTHING',
        ).bind(email, report)
      : env.DB.prepare(
          'UPDATE model_settings SET email_model = ?, report_model = ?, version = version + 1 WHERE id = 1 AND version = ?',
        ).bind(email, report, Number(current.etag));
  const [written] = await env.DB.batch([
    write,
    env.DB.prepare(
      "INSERT INTO owner_actions (owner,action_request_id,kind,request_hash,created_at,http_status) SELECT ?,?,'model_settings',?,?,200 WHERE changes() = 1",
    ).bind(owner, request.requestId, digest, nowS()),
  ]);
  if (written?.meta.changes !== 1) throw new UiError(Reason.ETAG_MISMATCH);
  return await getModelSettings(env);
}
