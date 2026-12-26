import { describe, expect, it } from 'vitest';
import type { ShellApp } from '@ziyixi/ui-shell';
import { appOfAlias, appTitle, changeWords, failureWords, isTunnel, jobKind, partTitle } from './names.ts';

// A made-up private row, as a page load would carry it.
const ROW = { id: 'sample-console', name: '样例应用', host: 'sample' } as ShellApp;

describe('names of what a report lists', () => {
  it('names an app from the catalog, then from the page rows, then by its own alias', () => {
    expect(appTitle('newsletter', [])).toBe('Newsletter 引擎');
    expect(appTitle('sample', [ROW])).toBe('样例应用');
    expect(appTitle('sample', [])).toBe('sample');
    expect(appTitle('-', [ROW])).toBe('未归属应用');
  });
  it('finds the app of a job by its alias alone', () => {
    const of = (key: string) => appOfAlias(key, [ROW]);
    expect(of('platform-backup')).toBe('platform');
    expect(of('sample-restore-drill')).toBe('sample');
    expect(of('constructor-backup')).toBe('-');
  });
  it('reads what a workload is from the part after its app', () => {
    expect(partTitle('sample', 'sample')).toBe('主服务');
    expect(partTitle('sample-backup', 'sample')).toBe('备份');
    expect(partTitle('sample-odd-name', 'sample')).toBe('odd-name');
    expect(partTitle('services-tunnel', '-')).toBe('服务隧道');
  });
  it('sorts jobs by what they are for', () => {
    expect(jobKind('sample-backup')).toBe('backup');
    expect(jobKind('sample-restore-drill')).toBe('drill');
    expect(jobKind('sample-collector')).toBe('work');
    expect(isTunnel('services-tunnel')).toBe(true);
    expect(isTunnel('tunneling')).toBe(false);
  });
  it('says why a run failed and what changed, and keeps an unknown code readable', () => {
    expect(failureWords('oom_killed', 137)).toBe('超出内存上限被终止（退出码 137）');
    expect(failureWords(undefined, 1)).toBeNull();
    expect(changeWords('daemon_ssh_failed')).toBe('SSH 登录出错停下');
    expect(changeWords('resolved_disk_high')).toBe('磁盘用了九成以上，已恢复');
    expect(changeWords('new_code')).toBe('new_code');
  });
});
