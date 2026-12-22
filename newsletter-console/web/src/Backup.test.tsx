import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AUTHORITY } from './Backup.tsx';
import { fixture, serve, show, world } from './test/world.tsx';

const section = async (name: string) => within(await screen.findByRole('region', { name }));

describe('备份', () => {
  it('answers first: the newest issue that is stored, how many there are, and what failed', async () => {
    serve(world());
    show('#/backup');
    const facts = (await screen.findByText('最近存好的一期')).parentElement!;
    expect(facts).toHaveTextContent(
      /最近存好的一期 10月29日，.+ 存好期刊 2 \/ 7 期已存材料 2 \/ 4 条已存没存成 3 份等着存 4 份/,
    );
    expect(screen.getByRole('note')).toHaveTextContent(`${AUTHORITY}个人事项不存进去，只在这里和邮件里看得到。`);
    expect(screen.getByRole('main').textContent).not.toMatch(/notion/i);
  });

  it('shows every day of every month, and a day with trouble in the words of each of its issues', async () => {
    serve(world());
    show('#/backup');
    const months = await section('每一期有没有存进思源');
    const day = (name: string) => months.getByRole('button', { name: new RegExp(name) });
    expect(day('10 月 27 日')).toHaveAccessibleName(/修订：有更新待存；日常：已存/);
    expect(day('10 月 25 日')).toHaveAccessibleName(/日常：没存成，会再试/);
    expect(day('10 月 28 日')).toHaveAccessibleName(/这天没有期刊/);
  });

  it("opens a day's issues in a window that the address holds", async () => {
    serve(world());
    show('#/backup');
    const recent = await section('最近几期');
    expect(recent.getAllByRole('listitem')).toHaveLength(7);
    fireEvent.click(recent.getByRole('button', { name: /修订：合成期刊：港口与小模型/ }));
    expect(window.location.hash).toBe('#/backup?open=2026-10-27');
    const opened = within(await screen.findByRole('dialog', { name: '10月27日 周二的存档' }));
    expect(opened.getByText(/日常，.+ 存好，带了 2 条材料/)).toBeVisible();
    expect(opened.getByRole('link', { name: '合成期刊：港口与小模型' })).toHaveAttribute(
      'href',
      '#/issues/00000000-0000-4000-8000-000000000027',
    );
    cleanup();
    show('#/backup?open=2026-10-28');
    expect(within(await screen.findByRole('dialog')).getByText('这天没有期刊。')).toBeVisible();
  });

  it('names the materials that failed, why, and when they are tried again', async () => {
    serve(world());
    show('#/backup');
    const failed = await section('没存成的材料');
    expect(failed.getByRole('listitem')).toHaveTextContent(
      /10\/28.*合成材料：航运保险.*这一份太大，思源那边不收，\S.+ 再试/,
    );
    expect(failed.getByText('另有 1 份记录整理不出可以存的正文。')).toBeVisible();
    cleanup();
    const { failed_materials: _none, unprepared_count: _zero, ...clean } = fixture('archive-status');
    serve(world({ '/api/v1/archiveStatus': clean }));
    show('#/backup');
    await section('最近几期');
    expect(screen.queryByRole('region', { name: '没存成的材料' })).toBeNull();
  });

  it('says when nothing is archived, and never claims a result it could not read', async () => {
    serve(
      world({ '/api/v1/archiveStatus': { ...fixture<Record<string, unknown>>('archive-status'), enabled: undefined } }),
    );
    show('#/backup');
    expect(await screen.findByText(/现在没有往思源里存/)).toBeVisible();
    cleanup();
    serve(world({ '/api/v1/archiveStatus': () => Response.json({}, { status: 503 }) }));
    show('#/backup');
    expect(await screen.findByText('存档到思源笔记，结果暂时读不到，稍后刷新。')).toBeVisible();
  });
});
