import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import {
  ArrowRight,
  CheckCircle2,
  CircleAlert,
  Cloud,
  Inbox,
  Mail,
  RefreshCw,
  Server,
  ShieldCheck,
} from 'lucide-react';
import { SetupCheck_Result } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import { api, timeOf } from '../api/client';
import { settingsQuery } from '../api/queries';
import { Button, Card, CopyButton, ErrorState, formatDate, Loading, PageHead, SectionTitle } from '../components/UI';

const RESULTS: Partial<Record<SetupCheck_Result, string>> = {
  [SetupCheck_Result.OK]: 'ok',
  [SetupCheck_Result.WARNING]: 'warning',
  [SetupCheck_Result.ERROR]: 'error',
  [SetupCheck_Result.PENDING]: 'pending',
};

export default function SetupPage() {
  const setup = useQuery({ queryKey: ['setup'], queryFn: () => api.getSetupStatus({ name: 'setupStatus' }) });
  const settings = useQuery(settingsQuery);
  const receiveAddress = settings.data?.receiveAddress || setup.data?.receiveAddress;

  return (
    <>
      <PageHead
        eyebrow="GETTING STARTED · 接入指引"
        title="连接你的邮箱"
        description="一个收信地址。Cloudflare 接收转发邮件，Mail Hero 保存并展示已送达的原件。"
        action={
          <Button
            variant="secondary"
            onClick={() => {
              setup.refetch();
              settings.refetch();
            }}
          >
            <RefreshCw size={16} /> 重新检测
          </Button>
        }
      />
      <div className="setup-grid">
        <div className="setup-main">
          <Card className="setup-hero">
            <span className="eyebrow">01 · 你的专属收信地址</span>
            <h2>把邮件转发到这里</h2>
            {settings.isPending && !receiveAddress ? (
              <Loading />
            ) : settings.isError && !receiveAddress ? (
              <ErrorState error={settings.error} retry={() => settings.refetch()} />
            ) : (
              <div className="setup-address">
                <code>{receiveAddress || '尚未配置收信地址'}</code>
                {receiveAddress && <CopyButton value={receiveAddress} label="复制地址" />}
              </div>
            )}
            <p>这是由 Cloudflare Email Routing 接收的地址，不需要开设邮箱账户，也不需要把原邮箱密码交给 Mail Hero。</p>
          </Card>
          {setup.isPending ? (
            <Loading label="正在读取接入方式…" />
          ) : setup.isError ? (
            <ErrorState error={setup.error} retry={() => setup.refetch()} />
          ) : (
            <div className="step-list">
              <Card className="setup-step">
                <div className="step-number">1</div>
                <div>
                  <h3>在 Cloudflare 配置邮件路由</h3>
                  <p>
                    为这个地址建立 Email Routing 规则，将收到的邮件交给 Mail Hero Worker。只配置专用收信子域的
                    MX，保留主邮箱已有的邮件设置。
                  </p>
                  <div className="step-tag">
                    <Cloud size={16} /> Cloudflare 侧配置一次
                  </div>
                </div>
              </Card>
              <Card className="setup-step">
                <div className="step-number">2</div>
                <div>
                  <h3>确认邮件保存与处理</h3>
                  <p>
                    Mail Hero 在 Cloudflare
                    保存原件，再由后台任务解析和安排投递。先发送一封合成邮件，确认收件箱能查看正文、附件和处理状态；配置检测通过不代表真实转发已到达。
                  </p>
                </div>
              </Card>
              <Card className="setup-step">
                <div className="step-number">3</div>
                <div>
                  <h3>在原邮箱开启转发</h3>
                  <p>
                    Gmail 通常会发送一封验证邮件到收信地址；在 Mail Hero 收件箱中打开它，再到 Gmail 完成确认。Exchange
                    可能需要管理员允许外部自动转发。
                  </p>
                  <div className="provider-links">
                    <a
                      href="https://support.google.com/mail/answer/10957?hl=zh-Hans"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Gmail 设置说明 <ArrowRight size={14} />
                    </a>
                    <a
                      href="https://learn.microsoft.com/zh-cn/defender-office-365/outbound-spam-policies-external-email-forwarding"
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Exchange 外部转发说明 <ArrowRight size={14} />
                    </a>
                  </div>
                </div>
              </Card>
              <Card className="setup-step">
                <div className="step-number">4</div>
                <div>
                  <h3>查看邮件，再决定是否自动投递</h3>
                  <p>
                    默认只保存来信。确认邮件内容、附件和来源正常后，配置 webhook
                    目标并在设置中打开自动投递。历史归档邮件不会被自动补发。
                  </p>
                  <div className="step-actions">
                    <Link to="/inbox" className="button button-secondary">
                      <Inbox size={16} /> 查看收件箱
                    </Link>
                    <Link to="/endpoints" className="button button-secondary">
                      配置 webhook <ArrowRight size={16} />
                    </Link>
                  </div>
                </div>
              </Card>
            </div>
          )}
        </div>
        <aside className="setup-side">
          <Card>
            <SectionTitle title="接入检测" detail="配置通过不等于已收到真实邮件。" />
            {setup.isPending ? (
              <Loading label="正在检查…" />
            ) : setup.isError ? (
              <ErrorState error={setup.error} retry={() => setup.refetch()} />
            ) : setup.data?.checks.length ? (
              <div className="check-list">
                {setup.data.checks.map((check) => (
                  <div className="check-row" key={check.id}>
                    <span className={`check-icon check-${RESULTS[check.result] ?? 'pending'}`}>
                      {check.result === SetupCheck_Result.OK ? <CheckCircle2 size={18} /> : <CircleAlert size={18} />}
                    </span>
                    <div>
                      <strong>{check.label}</strong>
                      {check.detail && <p>{check.detail}</p>}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted">尚无检测结果。可以在收件箱确认真实邮件是否到达。</p>
            )}
            {setup.data?.lastReceiveTime && (
              <p className="last-received">
                <Mail size={15} /> 最近收件：{formatDate(timeOf(setup.data.lastReceiveTime))}
              </p>
            )}
          </Card>
          <Card>
            <SectionTitle title="明确的边界" />
            <div className="privacy-list">
              <p>
                <Cloud size={17} /> 邮件内容保存在私有 R2，索引和处理状态保存在 D1；Cloudflare 会处理邮件原件。
              </p>
              <p>
                <Server size={17} /> 收件与后台处理由 Cloudflare 托管。这里只显示应用已登记的状态，不能代替 Gmail 或
                Exchange 的转发设置。
              </p>
              <p>
                <ShieldCheck size={17} /> 同一入口的邮件不能仅凭 From 保证来自哪个原邮箱。
              </p>
            </div>
          </Card>
        </aside>
      </div>
    </>
  );
}
