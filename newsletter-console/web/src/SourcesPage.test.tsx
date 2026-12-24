import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fixture, RECENT_DAYS, serve, show, world } from './test/world.tsx';

const CATALOG = '/api/v1/sourceCatalog';
const rail = async () => within(await screen.findByRole('navigation', { name: '看哪个方向' }));
const detail = async (name: string) => within(await screen.findByRole('dialog', { name }));

describe('来源', () => {
  it('shows all directions at once, and what could not be read', async () => {
    serve(world());
    show('#/sources');
    expect(await screen.findByRole('group', { name: '每个方向每天进候选的条数' })).toBeVisible();
    expect(screen.getByText('3 个，1 个没读到')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Synthetic World Wire/ }));
    await waitFor(() => {
      expect(window.location.hash).toBe('#/sources?show=03-world&open=synthetic-world-feed');
    });
    expect((await detail('Synthetic World Wire')).getAllByText('无法访问（http_error）')).not.toHaveLength(0);
    // The archive is what comes out of a run, not what goes in.
    expect(screen.getByRole('main').textContent).not.toMatch(/思源|notion/i);
  });

  it('shows the picked direction alone: its days, its sources, and its instructions as text', async () => {
    serve(world());
    show('#/sources?show=01-ai-ml');
    expect((await rail()).getByRole('link', { name: /AI/ })).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByRole('heading', { name: 'AI / ML 候选发现' })).toBeVisible();
    expect(await screen.findByRole('group', { name: 'AI方向每天的线索' })).toBeVisible();
    expect(screen.getByText(/^最近一次完成，2 条候选$/)).toBeVisible();
    expect(screen.getByRole('group', { name: '来源最近几次的情况' })).toBeVisible();
    expect(screen.getByText(/合成方向：只用于控制台测试。/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: '每个方向每天进候选的条数' })).toBeNull();
  });

  it('counts nothing of a run that still searches: the bars keep the run before it, by its day', async () => {
    const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
    const [newest, ...before] = recent.runs;
    const searching = { ...newest, state: 'running', funnel: [{ direction: '01-ai-ml' }, { direction: '03-world' }] };
    serve(world({ [RECENT_DAYS]: { runs: [searching, ...before] } }));
    show('#/sources');
    expect(await screen.findByRole('region', { name: '10月27日，每个方向找到多少线索' })).toBeVisible();
    expect(screen.queryByText(/^0 条/)).toBeNull();
    fireEvent.click((await rail()).getByRole('link', { name: /AI/ }));
    expect(await screen.findByText(/^最近一次完成$/)).toBeVisible();
  });

  it('says that no run kept where its leads went, once the runs are read', async () => {
    serve(world({ [RECENT_DAYS]: { runs: [] } }));
    show('#/sources');
    expect(await screen.findByText('最近的运行没有留下线索的去向。')).toBeVisible();
  });

  it('opens a source: what it sent, how each run went, and its address only when it is one', async () => {
    const catalog = fixture<{ sources: Record<string, unknown>[] }>('source-catalog');
    const answers = world();
    serve(answers);
    show('#/sources?show=01-ai-ml&open=synthetic-ml-feed');
    const source = await detail('Synthetic ML Notes');
    expect(source.getByRole('group', { name: '最近几次送来的条数' })).toBeVisible();
    expect(source.getAllByText('4 条线索（14 条中 6 条可用）')).toHaveLength(2);
    expect(source.getByRole('link', { name: '打开订阅源' })).toHaveAttribute('rel', 'noopener noreferrer');
    const [first, ...rest] = catalog.sources;
    answers[CATALOG] = { ...catalog, sources: [{ ...first, url: 'javascript:alert(1)' }, ...rest] };
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: '打开订阅源' })).toBeNull();
    });
  });

  it('says that a source is switched off', async () => {
    serve(world());
    show('#/sources?show=03-world&open=synthetic-paused-feed');
    const source = await detail('Synthetic Paused');
    expect(source.getByText(/现在停用，运行不读它/)).toBeVisible();
    expect(source.getByText('还没有读过。')).toBeVisible();
  });

  it('keeps the settings behind the last entry: the limits, the rules and the versions', async () => {
    serve(world());
    show('#/sources?show=config');
    expect(await screen.findByRole('group', { name: '每一步最慢的一次离时限多远' })).toBeVisible();
    expect(screen.getByText('每期条目上限')).toBeVisible();
    expect(screen.getByText(/已是上次检查到的版本，/)).toBeVisible();
    const versions = within(screen.getByRole('group', { name: '最近用过的版本' })).getAllByRole('listitem');
    expect(versions[0]).toHaveTextContent('89abcde10月29日，现在用的2 次运行');
    expect(screen.getByRole('link', { name: '看现在的版本 89abcde' })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('never links a version whose address is not http or https', async () => {
    const catalog = fixture<{ config: Record<string, unknown> }>('source-catalog');
    const config = { ...catalog.config, revision_url: 'javascript:alert(1)' };
    serve(world({ [CATALOG]: { ...catalog, config } }));
    show('#/sources?show=config');
    expect(await screen.findByRole('group', { name: '最近用过的版本' })).toBeVisible();
    expect(screen.queryByRole('link', { name: /看现在的版本/ })).toBeNull();
  });

  it('shows all of them for a direction it does not know, and says when it cannot read them', async () => {
    const answers = world();
    serve(answers);
    show('#/sources?show=gone');
    expect((await rail()).getByRole('link', { name: '全部' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('3 个，1 个没读到')).toBeVisible();
  });

  it('says that the sources cannot be read', async () => {
    serve(world({ [CATALOG]: () => new Response('unavailable', { status: 503 }) }));
    show('#/sources');
    expect(await screen.findByText('来源暂时读不到，稍后刷新。')).toBeVisible();
  });
});
