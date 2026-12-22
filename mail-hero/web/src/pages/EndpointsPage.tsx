import { useState, type FormEvent } from 'react';
import { Select } from '@ziyixi/ui-kit';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  CirclePause,
  EyeOff,
  KeyRound,
  LockKeyhole,
  LockOpen,
  Plus,
  Send,
  ShieldCheck,
  Webhook,
} from 'lucide-react';
import { CheckEndpointResponse_CheckResult } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { Endpoint_AuthType, type Endpoint } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import type { Overview } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import { api, ApiError, idOf, newRequestId, timeOf } from '../api/client';
import { endpointsQuery, overviewQuery, settingsQuery } from '../api/queries';
import { Button, Card, Empty, ErrorState, formatDate, Loading, Modal, PageHead, SectionTitle } from '../components/UI';

function blockedReasonText(code: string): string {
  if (code === 'http_404') return '目标返回 404（路径不存在）';
  if (code === 'http_405') return '目标返回 405（方法不被允许）';
  if (/^http_3\d\d$/.test(code)) return '目标返回重定向';
  if (code === 'http_401' || code === 'http_403') return '认证被拒绝，请轮换凭据后解除';
  if (code === 'credential_or_target_invalid') return '凭据或目标地址无效';
  return code;
}
// Mirrors the Worker: route-class blocks get at most 8 six-hour rechecks, then stay until the owner unblocks.
const ROUTE_BLOCK_MAX_RECHECKS = 8;
function isRouteBlock(code: string): boolean {
  return code === 'http_404' || code === 'http_405' || /^http_3\d\d$/.test(code);
}
function recheckText(endpoint: Endpoint): string {
  const armed = endpoint.blockedRecheckCount;
  if (!endpoint.blockedReason || !isRouteBlock(endpoint.blockedReason)) return '';
  if (!endpoint.blockExpireTime)
    return armed >= ROUTE_BLOCK_MAX_RECHECKS
      ? `自动复查已用完（${ROUTE_BLOCK_MAX_RECHECKS} 次，约 2 天），请核查目标后手动解除阻断。`
      : '';
  // The Worker counts a recheck when it arms the cooldown, so the scheduled one
  // is included; zero means a cooldown set without counting (an older block).
  const next = Math.min(armed, ROUTE_BLOCK_MAX_RECHECKS);
  if (next < 1) return `自动复查已用 0/${ROUTE_BLOCK_MAX_RECHECKS} 次；这次复查不计入上限。`;
  return `自动复查已用 ${next - 1}/${ROUTE_BLOCK_MAX_RECHECKS} 次，${next >= ROUTE_BLOCK_MAX_RECHECKS ? '下一次是最后一次；仍返回同类错误时将保持阻断，直到你手动解除。' : `下一次是第 ${next} 次。`}`;
}
// The Worker writes retry_after_over_24h; retry_after_too_long is an older spelling.
function pausedReasonText(reason: string): string {
  return reason === 'retry_after_over_24h' || reason === 'retry_after_too_long'
    ? '接收方要求等待超过 24 小时；请核查后手动恢复。'
    : reason;
}

interface EndpointDraft {
  label: string;
  url: string;
  auth_type: 'bearer' | 'basic';
  credential: string;
  rate_per_minute: string;
  timeout_seconds: string;
}
const AUTH_TYPES: { value: EndpointDraft['auth_type']; label: string }[] = [
  { value: 'bearer', label: 'Bearer token' },
  { value: 'basic', label: 'Basic' },
];

const blank: EndpointDraft = {
  label: '',
  url: '',
  auth_type: 'bearer',
  credential: '',
  rate_per_minute: '2',
  timeout_seconds: '20',
};

const authOf = (endpoint: Endpoint): EndpointDraft['auth_type'] =>
  endpoint.authType === Endpoint_AuthType.BASIC ? 'basic' : 'bearer';

type ModalKind = 'create' | 'edit' | 'rotate' | 'check' | 'test';

/** Whether saving `draft` over `endpoint` needs a new credential: a new origin or authentication type. */
function credentialRequired(draft: EndpointDraft, endpoint: Endpoint): boolean {
  try {
    return new URL(draft.url).origin !== new URL(endpoint.uri).origin || draft.auth_type !== authOf(endpoint);
  } catch {
    /* Invalid URL is reported by the field. */
    return false;
  }
}

/** The form filled from a saved endpoint; its credential is never echoed back. */
function draftOf(endpoint: Endpoint): EndpointDraft {
  return {
    label: endpoint.displayName,
    url: endpoint.uri,
    auth_type: authOf(endpoint),
    credential: '',
    rate_per_minute: String(endpoint.ratePerMinute || 2),
    timeout_seconds: String(endpoint.timeoutSeconds || 20),
  };
}

/** The endpoint fields the form edits, as the API takes them. */
function fieldsOf(draft: EndpointDraft) {
  return {
    displayName: draft.label.trim(),
    uri: draft.url.trim(),
    authType: draft.auth_type === 'basic' ? Endpoint_AuthType.BASIC : Endpoint_AuthType.BEARER,
    ratePerMinute: Number(draft.rate_per_minute),
    timeoutSeconds: Number(draft.timeout_seconds),
  };
}

/** UpdateEndpoint with the form's fields, and the credential unless it is empty. */
function updateRequest(endpoint: Endpoint, fields: ReturnType<typeof fieldsOf>, credential: string) {
  return {
    endpoint: { name: endpoint.name, etag: endpoint.etag, ...fields, credential },
    updateMask: {
      paths: [
        'display_name',
        'uri',
        'auth_type',
        'rate_per_minute',
        'timeout_seconds',
        ...(credential ? ['credential'] : []),
        'etag',
      ],
    },
  };
}

function unblockNotice(affected: number): string {
  return affected > 0
    ? `已解除此目标 ${affected} 个版本的阻断，自动复查次数已重新计数。等待中的事件现在会重试；创建超过 7 天的事件已过自动重试窗口，需在投递记录中手动重试。目标仍有问题时会再次阻断。顶部提醒会在下次后台检查（约 10 分钟内）后更新。`
    : '此目标没有被阻断的版本。提醒中的阻断可能属于其他或已归档的目标，也可能已在上次后台检查后解除；请在投递记录中查看。';
}

/**
 * Whether deliveries wait on a blocked revision while `selected`'s current one is not blocked. The alert also counts
 * blocked revisions of other and archived endpoints, so it cannot say which endpoint owns the block. /overview serves
 * the stored alert, refreshed about every 10 minutes: hide it here after an unblock of this endpoint until a later
 * check still reports it.
 */
function olderRevisionBlock(
  selected: Endpoint,
  overview: Overview | undefined,
  unblocked: { id: string; at: number } | null,
): boolean {
  const blockedAlert = overview?.activeAlerts.find((alert) => alert.code === 'endpoint_blocked');
  const clearedHere =
    !!blockedAlert &&
    !!unblocked &&
    unblocked.id === idOf(selected.name) &&
    !(Date.parse(timeOf(blockedAlert.lastSeenTime) || '') >= unblocked.at);
  return !selected.blockedReason && !!blockedAlert && !blockedAlert.metrics['current_blocked'] && !clearedHere;
}

/** One action at a time: its dialog, then its notice or error and fresh queries. */
function useActions() {
  const queryClient = useQueryClient();
  const [modal, setModal] = useState<ModalKind | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  async function perform<T>(work: () => Promise<T>, success: string | ((value: T) => string)) {
    setBusy(true);
    setActionError('');
    try {
      const result = await work();
      setModal(null);
      setNotice(typeof success === 'function' ? success(result) : success);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['endpoints'] }),
        queryClient.invalidateQueries({ queryKey: ['settings'] }),
        queryClient.invalidateQueries({ queryKey: ['overview'] }),
      ]);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : '操作失败，请重试');
      // The Worker bumps the version itself (e.g. a Retry-After pause); reload it so a retry is not another 409.
      if (error instanceof ApiError && error.status === 409)
        await queryClient.invalidateQueries({ queryKey: ['endpoints'] });
    } finally {
      setBusy(false);
    }
  }
  return { modal, setModal, busy, actionError, setActionError, notice, setNotice, perform };
}

export default function EndpointsPage() {
  const endpoints = useQuery(endpointsQuery);
  const settings = useQuery(settingsQuery);
  const overview = useQuery(overviewQuery);
  const [selectedId, setSelectedId] = useState('');
  const { modal, setModal, busy, actionError, setActionError, notice, setNotice, perform } = useActions();
  const [draft, setDraft] = useState<EndpointDraft>(blank);
  const [requestId, setRequestId] = useState('');
  const [unblocked, setUnblocked] = useState<{ id: string; at: number } | null>(null);
  const items = endpoints.data || [];
  const selected = items.find((item) => idOf(item.name) === selectedId) || items[0];
  const needsNewCredential = modal === 'edit' && !!selected && credentialRequired(draft, selected);
  // The first endpoint stays selected once the list arrives, even if a new one sorts before it.
  const firstItem = items[0];
  if (!selectedId && firstItem) setSelectedId(idOf(firstItem.name));
  function open(kind: typeof modal, endpoint?: Endpoint) {
    setActionError('');
    setNotice('');
    setRequestId(newRequestId());
    setDraft(endpoint ? draftOf(endpoint) : blank);
    if (endpoint) setSelectedId(idOf(endpoint.name));
    setModal(kind);
  }
  function submitForm(event: FormEvent) {
    event.preventDefault();
    const fields = fieldsOf(draft);
    if (modal === 'create')
      void perform(
        () => api.createEndpoint({ endpoint: { ...fields, credential: draft.credential }, requestId }),
        '目标已创建。',
      );
    // The form's fields, and the credential only while a new origin or authentication type asks for one: one typed
    // before the old address was put back belongs to another service.
    else if (selected)
      void perform(
        () => api.updateEndpoint(updateRequest(selected, fields, needsNewCredential ? draft.credential : '')),
        '目标已更新。新 URL 只影响之后的邮件。',
      );
  }
  async function setPaused(endpoint: Endpoint, paused: boolean) {
    await perform(
      () =>
        api.updateEndpoint({
          endpoint: { name: endpoint.name, etag: endpoint.etag, paused },
          updateMask: { paths: ['paused', 'etag'] },
        }),
      paused ? '目标已暂停；收信仍继续。' : '目标已恢复。',
    );
  }
  async function unblock(endpoint: Endpoint) {
    const at = Date.now();
    await perform(
      () => api.unblockEndpoint({ name: endpoint.name, etag: endpoint.etag, requestId: newRequestId() }),
      (value) => {
        setUnblocked({ id: idOf(endpoint.name), at });
        return unblockNotice(value.affectedRevisionCount);
      },
    );
  }
  const olderRevisionBlocked = !!selected && olderRevisionBlock(selected, overview.data, unblocked);

  return (
    <>
      <PageHead
        eyebrow="WEBHOOK · 交付目标"
        title="Webhook 目标"
        description="邮件会按保存时选定的目标版本发送。编辑 URL 不会悄悄改送历史事件。"
        action={
          <Button onClick={() => open('create')}>
            <Plus size={16} /> 新建目标
          </Button>
        }
      />
      <Banners notice={notice} error={modal ? '' : actionError} />
      {endpoints.isPending ? (
        <Loading label="正在读取目标…" />
      ) : endpoints.isError ? (
        <ErrorState error={endpoints.error} retry={() => void endpoints.refetch()} />
      ) : items.length === 0 ? (
        <NoEndpoints create={() => open('create')} />
      ) : (
        <div className="endpoint-grid">
          <EndpointList
            items={items}
            selectedName={selected?.name}
            current={settings.data?.currentEndpoint}
            select={setSelectedId}
          />
          {selected && (
            <EndpointDetail
              endpoint={selected}
              busy={busy}
              olderRevisionBlocked={olderRevisionBlocked}
              open={open}
              unblock={() => void unblock(selected)}
              setPaused={(endpoint, paused) => void setPaused(endpoint, paused)}
            />
          )}
        </div>
      )}
      {modal && (
        <EndpointDialogs
          modal={modal}
          selected={selected}
          draft={draft}
          setDraft={setDraft}
          requestId={requestId}
          needsNewCredential={needsNewCredential}
          submit={submitForm}
          busy={busy}
          error={actionError}
          close={() => setModal(null)}
          perform={perform}
        />
      )}
    </>
  );
}

/** The last action's outcome: a notice when it worked, its error when it did not (a dialog shows its own). */
function Banners({ notice, error }: { notice: string; error: string }) {
  return (
    <>
      {notice && (
        <div className="success-banner" role="status">
          {notice}
        </div>
      )}
      {error && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
    </>
  );
}

function NoEndpoints({ create }: { create: () => void }) {
  return (
    <Card>
      <Empty
        icon={<Webhook size={27} />}
        title="还没有 webhook 目标"
        detail="先创建一个通用目标，再到设置中开启自动投递。收信箱现在就可以独立使用。"
        action={
          <Button onClick={create}>
            <Plus size={16} /> 创建第一个目标
          </Button>
        }
      />
    </Card>
  );
}

function EndpointList({
  items,
  selectedName,
  current,
  select,
}: {
  items: Endpoint[];
  selectedName: string | undefined;
  current: string | undefined;
  select: (id: string) => void;
}) {
  return (
    <div className="endpoint-list">
      {items.map((endpoint) => (
        <button
          key={endpoint.name}
          className={`endpoint-list-item ${selectedName === endpoint.name ? 'active' : ''}`}
          onClick={() => select(idOf(endpoint.name))}
        >
          <span className="endpoint-list-icon">
            <Webhook size={19} />
          </span>
          <span>
            <strong>{endpoint.displayName}</strong>
            <small>{endpoint.uri}</small>
          </span>
          {current === endpoint.name && <span className="active-target-mark">当前</span>}
        </button>
      ))}
    </div>
  );
}

/** The selected endpoint: its card, diagnostics and the scope of a change. */
function EndpointDetail({
  endpoint,
  busy,
  olderRevisionBlocked,
  open,
  unblock,
  setPaused,
}: {
  endpoint: Endpoint;
  busy: boolean;
  olderRevisionBlocked: boolean;
  open: (kind: ModalKind, endpoint: Endpoint) => void;
  unblock: () => void;
  setPaused: (endpoint: Endpoint, paused: boolean) => void;
}) {
  // The Worker keeps an expired cooldown block until the next delivery rechecks the target.
  const blockedUntil = timeOf(endpoint.blockExpireTime);
  const cooled =
    // eslint-disable-next-line react-hooks/purity -- whether the cooldown has ended is read from the clock at each render on purpose.
    !!endpoint.blockedReason && !!blockedUntil && Date.parse(blockedUntil) <= Date.now();
  return (
    <div className="endpoint-detail">
      <Card>
        <div className="endpoint-detail-head">
          <div className="endpoint-emblem">
            <Webhook size={23} />
          </div>
          <div>
            <span className="eyebrow">WEBHOOK ENDPOINT</span>
            <h2>{endpoint.displayName}</h2>
            <p>{endpoint.uri}</p>
          </div>
          <span
            className={`endpoint-state ${endpoint.paused || cooled ? 'paused' : endpoint.blockedReason ? 'blocked' : 'running'}`}
          >
            {endpoint.paused ? '已暂停' : cooled ? '待复查' : endpoint.blockedReason ? '已阻断' : '可用'}
          </span>
        </div>
        <EndpointFacts endpoint={endpoint} />
        {endpoint.pausedReason && (
          <div className="inline-error">此目标已暂停：{pausedReasonText(endpoint.pausedReason)}</div>
        )}
        {endpoint.blockedReason && (
          <BlockNotice
            reason={endpoint.blockedReason}
            endpoint={endpoint}
            cooled={cooled}
            blockedUntil={blockedUntil}
            busy={busy}
            unblock={unblock}
          />
        )}
        {olderRevisionBlocked && (
          <div className="inline-error endpoint-notice">
            <span>
              有等待中的投递停在已阻断的目标版本上，而此目标的当前版本未阻断；无法从这里确定它们属于此目标的旧版本、其他目标还是已归档目标。解除阻断只清除此目标所有版本的阻断，结果会显示实际解除的版本数。
            </span>
            <Button variant="secondary" loading={busy} onClick={unblock}>
              <LockOpen size={16} /> 解除阻断
            </Button>
          </div>
        )}
        <div className="endpoint-action-bar">
          <Button onClick={() => open('edit', endpoint)}>编辑目标</Button>
          <Button variant="secondary" onClick={() => open('rotate', endpoint)}>
            <KeyRound size={16} /> 轮换凭据
          </Button>
          <Button variant="secondary" loading={busy} onClick={() => setPaused(endpoint, !endpoint.paused)}>
            {endpoint.paused ? (
              <>
                <CheckCircle2 size={16} /> 恢复
              </>
            ) : (
              <>
                <CirclePause size={16} /> 暂停
              </>
            )}
          </Button>
        </div>
      </Card>
      <Card>
        <SectionTitle title="诊断与测试" detail="连接检查不会请求业务接口；测试事件会真正发往目标。" />
        <div className="diagnostic-actions">
          <button onClick={() => open('check', endpoint)}>
            <Activity size={18} />
            <span>
              <strong>检查连接</strong>
              <small>检查 URL 与允许的目标域名</small>
            </span>
            <ArrowRight size={16} />
          </button>
          <button onClick={() => open('test', endpoint)}>
            <Send size={18} />
            <span>
              <strong>发送测试事件</strong>
              <small>合成邮件，会真实调用消费者</small>
            </span>
            <ArrowRight size={16} />
          </button>
        </div>
      </Card>
      <Card>
        <SectionTitle title="配置范围" />
        <div className="fact-callout">
          <ShieldCheck size={19} />
          <p>更改目标 URL 会创建新版本。已有交付继续使用它们保存时的目标；凭据轮换可明确选择影响范围。</p>
        </div>
        <Link to="/deliveries" className="text-link">
          查看投递记录 <ArrowRight size={15} />
        </Link>
      </Card>
    </div>
  );
}

function EndpointFacts({ endpoint }: { endpoint: Endpoint }) {
  return (
    <div className="endpoint-facts">
      <div>
        <span>认证方式</span>
        <strong>
          <LockKeyhole size={15} />
          {endpoint.authType === Endpoint_AuthType.NONE
            ? '无认证'
            : endpoint.authType === Endpoint_AuthType.BASIC
              ? 'Basic'
              : 'Bearer'}
        </strong>
      </div>
      <div>
        <span>凭据</span>
        <strong>{endpoint.credentialConfigured ? '已设置 · 不回显' : '未设置'}</strong>
      </div>
      <div>
        <span>交付频率</span>
        <strong>{endpoint.ratePerMinute || 2} 次 / 分钟</strong>
      </div>
      <div>
        <span>请求超时</span>
        <strong>{endpoint.timeoutSeconds || 20} 秒</strong>
      </div>
    </div>
  );
}

/** The current revision's block, its cooldown and rechecks, and the way to lift it. */
function BlockNotice({
  reason,
  endpoint,
  cooled,
  blockedUntil,
  busy,
  unblock,
}: {
  reason: string;
  endpoint: Endpoint;
  cooled: boolean;
  blockedUntil: string | null;
  busy: boolean;
  unblock: () => void;
}) {
  return (
    <div className={`${cooled ? 'warning-banner' : 'inline-error'} endpoint-notice`}>
      <span>
        {cooled
          ? `当前目标版本曾被阻断：${blockedReasonText(reason)}。冷却已结束，下一次投递时会自动复查。`
          : `当前目标版本已阻断：${blockedReasonText(reason)}。${blockedUntil ? `将于 ${formatDate(blockedUntil)} 自动重试。` : '自动投递已停止。'}`}
        {recheckText(endpoint)}
      </span>
      <Button variant="secondary" loading={busy} onClick={unblock}>
        <LockOpen size={16} /> 解除阻断
      </Button>
    </div>
  );
}

/** The add or edit form; a changed origin or authentication type needs a new credential. */
function EndpointFormModal({
  kind,
  displayName,
  draft,
  setDraft,
  needsNewCredential,
  submit,
  busy,
  error,
  close,
}: {
  kind: 'create' | 'edit';
  displayName: string | undefined;
  draft: EndpointDraft;
  setDraft: (draft: EndpointDraft) => void;
  needsNewCredential: boolean;
  submit: (event: FormEvent) => void;
  busy: boolean;
  error: string;
  close: () => void;
}) {
  return (
    <Modal
      title={kind === 'create' ? '新建 webhook 目标' : `编辑 ${displayName}`}
      onClose={() => !busy && close()}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button type="submit" form="endpoint-form" loading={busy}>
            {kind === 'create' ? '创建目标' : '保存更改'}
          </Button>
        </>
      }
    >
      <form id="endpoint-form" onSubmit={submit} className="form-stack">
        <label className="field">
          <span>显示名称</span>
          <input
            required
            maxLength={80}
            value={draft.label}
            onChange={(event) => setDraft({ ...draft, label: event.target.value })}
            placeholder="例如：Todofy"
          />
        </label>
        <label className="field">
          <span>目标 URL（公网 HTTPS）</span>
          <input
            required
            type="url"
            value={draft.url}
            onChange={(event) => setDraft({ ...draft, url: event.target.value })}
            placeholder="https://example.com/hooks/mail"
          />
          <small>目标域名必须在部署时明确允许；不支持私网 HTTP 地址。</small>
        </label>
        <div className="form-two">
          <Select<EndpointDraft['auth_type']>
            label="认证方式"
            showLabel
            value={draft.auth_type}
            options={AUTH_TYPES}
            onChange={(auth_type) => setDraft({ ...draft, auth_type })}
          />
          <label className="field">
            <span>每分钟最多</span>
            <input
              required
              type="number"
              min="1"
              max="60"
              value={draft.rate_per_minute}
              onChange={(event) => setDraft({ ...draft, rate_per_minute: event.target.value })}
            />
          </label>
        </div>
        {(kind === 'create' || needsNewCredential) && (
          <label className="field">
            <span>{draft.auth_type === 'basic' ? 'Basic 凭据（username:password）' : 'Bearer token'}</span>
            <input
              required
              type="password"
              autoComplete="new-password"
              value={draft.credential}
              onChange={(event) => setDraft({ ...draft, credential: event.target.value })}
            />
            <small>
              {needsNewCredential
                ? '目标 origin 或认证方式已变化，必须重新输入凭据；旧版本仍保留原凭据。'
                : '保存后不会回显。请在正规服务配置流程中取得密钥。'}
            </small>
          </label>
        )}
        <label className="field">
          <span>HTTP 超时（秒）</span>
          <input
            required
            type="number"
            min="1"
            max="120"
            value={draft.timeout_seconds}
            onChange={(event) => setDraft({ ...draft, timeout_seconds: event.target.value })}
          />
        </label>
        {kind === 'edit' && <p className="fact-callout">更改 URL 只作用于之后的新事件；旧交付仍指向原版本。</p>}
        {error && <p className="inline-error">{error}</p>}
      </form>
    </Modal>
  );
}

/** A confirmation dialog's state and its two ways out. */
interface ConfirmProps {
  busy: boolean;
  error: string;
  close: () => void;
  confirm: () => void;
}

function RotateModal({
  busy,
  error,
  close,
  confirm,
  credential,
  setCredential,
}: ConfirmProps & { credential: string; setCredential: (credential: string) => void }) {
  return (
    <Modal
      title="轮换目标凭据"
      onClose={() => !busy && close()}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button loading={busy} disabled={!credential} onClick={confirm}>
            更新凭据
          </Button>
        </>
      }
    >
      <p>相同 origin 的历史版本会使用新凭据；事件 ID 和请求正文保持不变。</p>
      <label className="field">
        <span>新凭据</span>
        <input
          type="password"
          autoComplete="new-password"
          value={credential}
          onChange={(event) => setCredential(event.target.value)}
        />
      </label>
      <p className="muted small">
        <EyeOff size={14} /> 现有凭据不会回显。
      </p>
      {error && <p className="inline-error">{error}</p>}
    </Modal>
  );
}

function CheckModal({ busy, error, close, confirm }: ConfirmProps) {
  return (
    <Modal
      title="检查连接"
      onClose={() => !busy && close()}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            关闭
          </Button>
          <Button loading={busy} onClick={confirm}>
            开始检查
          </Button>
        </>
      }
    >
      <p>只检查 URL 格式和允许的目标域名，不验证 DNS、TLS 或业务接收协议。不会向业务 URL 发送 POST。</p>
      {error && <p className="inline-error">{error}</p>}
    </Modal>
  );
}

function TestModal({ busy, error, close, confirm, displayName }: ConfirmProps & { displayName: string }) {
  return (
    <Modal
      title="发送合成测试事件？"
      danger
      onClose={() => !busy && close()}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button variant="danger" loading={busy} onClick={confirm}>
            确认发送
          </Button>
        </>
      }
    >
      <p>
        这会向 <strong>{displayName}</strong>{' '}
        真实发送一条合成邮件事件。接收方可能据此执行真实业务；请先确认目标允许测试。
      </p>
      {error && <p className="inline-error">{error}</p>}
    </Modal>
  );
}

type Perform = ReturnType<typeof useActions>['perform'];

/** The open dialog: the endpoint form, or a credential rotation, connection check or test event on `selected`. */
function EndpointDialogs({
  modal,
  selected,
  draft,
  setDraft,
  requestId,
  needsNewCredential,
  submit,
  busy,
  error,
  close,
  perform,
}: {
  modal: ModalKind;
  selected: Endpoint | undefined;
  draft: EndpointDraft;
  setDraft: (draft: EndpointDraft) => void;
  requestId: string;
  needsNewCredential: boolean;
  submit: (event: FormEvent) => void;
  busy: boolean;
  error: string;
  close: () => void;
  perform: Perform;
}) {
  return (
    <>
      {(modal === 'create' || modal === 'edit') && (
        <EndpointFormModal
          kind={modal}
          displayName={selected?.displayName}
          draft={draft}
          setDraft={setDraft}
          needsNewCredential={needsNewCredential}
          submit={submit}
          busy={busy}
          error={error}
          close={close}
        />
      )}
      {modal === 'rotate' && selected && (
        <RotateModal
          busy={busy}
          error={error}
          close={close}
          confirm={() =>
            void perform(
              () =>
                api.rotateEndpointCredential({
                  name: selected.name,
                  credential: draft.credential,
                  etag: selected.etag,
                }),
              '凭据已轮换。',
            )
          }
          credential={draft.credential}
          setCredential={(credential) => setDraft({ ...draft, credential })}
        />
      )}
      {modal === 'check' && selected && (
        <CheckModal
          busy={busy}
          error={error}
          close={close}
          confirm={() =>
            void perform(
              () => api.checkEndpoint({ name: selected.name }),
              (check) =>
                `检查完成：URL ${check.uriAllowed ? '符合策略' : '被阻止'}，DNS ${check.dns === CheckEndpointResponse_CheckResult.NOT_CHECKED ? '未检查' : '失败或被阻止'}；TLS 与业务接收协议仍未验证。`,
            )
          }
        />
      )}
      {modal === 'test' && selected && (
        <TestModal
          busy={busy}
          error={error}
          close={close}
          confirm={() =>
            void perform(
              () => api.testEndpoint({ name: selected.name, requestId }),
              (value) => `测试事件已创建：${idOf(value.delivery?.name ?? '')}。请到投递记录确认结果。`,
            )
          }
          displayName={selected.displayName}
        />
      )}
    </>
  );
}
