import { cleanup, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fixture, serve, show, world } from './test/world.tsx';

const section = async (name: string) => within(await screen.findByRole('region', { name }));

describe('the engine, on the run records page', () => {
  it("shows Fleet's counts and words for the service, and what it runs", async () => {
    const overview = fixture<Record<string, unknown>>('overview');
    serve(world({ '/api/v1/overview': { ...overview, engine_revision: 'fedcba9876543210' } }));
    show('#/runs');
    const service = await section('服务状态');
    expect(service.getByText('后台进程').nextElementSibling).toHaveTextContent('健康');
    expect(service.getByText('发布入口').nextElementSibling).toHaveTextContent('可接收');
    expect(service.getByText('排队').nextElementSibling).toHaveTextContent('0');
    expect(service.getByText('进行中').nextElementSibling).toHaveTextContent('0');
    expect(service.getByText('未确认完成记录').nextElementSibling).toHaveTextContent('2');
    expect(service.getByText(/Notion 备份·创建 1 · Notion 备份·更新 1/)).toBeVisible();
    expect(service.getByText('引擎版本').nextElementSibling).toHaveTextContent('fedcba9');
    expect(service.getByText('内容配置').nextElementSibling).toHaveTextContent('89abcde');
    expect(service.getByText('最近投递记录').closest('li')).toHaveTextContent(
      /^最近投递记录●邮件服务已接收10月29日一期 · 更新于 .+$/,
    );
  });

  it("shows Fleet's latest delivery, the newest settled one, even when it is not the latest issue's", async () => {
    const overview = fixture<{ latest_delivery: Record<string, unknown> }>('overview');
    const latest = {
      ...overview.latest_delivery,
      issue_date: '2026-10-27',
      delivery: { state: 'unknown', update_time: '2026-10-29T15:10:00Z' },
    };
    serve(world({ '/api/v1/overview': { ...overview, latest_delivery: latest } }));
    show('#/runs');
    const row = (await section('服务状态')).getByText('最近投递记录').closest('li');
    expect(row).toHaveTextContent('10月27日');
    expect(row).toHaveTextContent('◆结果尚未确认');
    cleanup();
    serve(world({ '/api/v1/overview': { ...overview, latest_delivery: undefined } }));
    show('#/runs');
    expect((await section('服务状态')).getByText('最近投递记录').closest('li')).toHaveTextContent('○尚无投递');
  });

  it('lists the external interfaces, the backup as an asynchronous copy', async () => {
    serve(world());
    show('#/runs');
    const deps = await section('外部接口');
    const rows = deps.getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('strong')?.textContent)).toEqual([
      '订阅源 HTTP',
      'Model Router',
      'Todofy 个人事项',
      '邮件服务',
      'Notion 备份',
    ]);
    expect(rows[4]).toHaveTextContent('异步副本，写在记录之后');
    expect(rows[2]).toHaveTextContent('可选，仅你可见');
    // The latest run fetched no personal items: Newsletter's OK over no call is not 正常.
    expect(rows[2]).toHaveTextContent('○没有调用');
    expect(rows[2]).not.toHaveTextContent('正常');
    expect(rows[3]).toHaveTextContent('●正常');
  });
});
