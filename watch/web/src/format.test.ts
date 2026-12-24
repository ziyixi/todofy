import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { FailureReason, Watch_PauseReason, Watch_State } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { PreviewFetchSchema } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import {
  changeText,
  failureText,
  fullAddress,
  healthGroup,
  hostOf,
  openFailureText,
  relative,
  sharedUrl,
  values,
  watchState,
  when,
} from './format.ts';
import { change, watch } from './test/fakeServer.ts';

const NOW = Date.parse('2026-10-01T08:00:00Z');

describe('format', () => {
  it('reads the add-from-phone fragment, and nothing malformed', () => {
    expect(sharedUrl(`#u=${encodeURIComponent('https://a.example.com/x?y=1&z=2')}`)).toBe(
      'https://a.example.com/x?y=1&z=2',
    );
    expect(sharedUrl('#x=1&u=https%3A%2F%2Fb.example.com')).toBe('https://b.example.com');
    expect(sharedUrl('#u=%E0%A4%A')).toBe('');
    expect(sharedUrl('')).toBe('');
  });

  it('puts https:// before an address that names no scheme', () => {
    expect(fullAddress(' a.example.com/x?y=1 ')).toBe('https://a.example.com/x?y=1');
    expect(fullAddress('//a.example.com')).toBe('https://a.example.com');
    expect(fullAddress('a.example.com:8080/x')).toBe('https://a.example.com:8080/x');
    for (const same of ['https://a.example.com', 'http://a.example.com', 'ftp://a.example.com', ''])
      expect(fullAddress(same)).toBe(same);
  });

  it('says times in the browser zone and relative to now', () => {
    expect(when(timestampFromMs(NOW))).toBe('10-01 16:00');
    expect(relative(timestampFromMs(NOW - 3 * 60_000), NOW)).toBe('3 分钟前');
    expect(relative(timestampFromMs(NOW + 5 * 3_600_000), NOW)).toBe('5 小时后');
    expect(relative(undefined, NOW)).toBe('—');
  });

  it('names failures as what failed, never as no change, and says what is wrong with a watch', () => {
    expect(failureText(FailureReason.HTTP_ERROR, 404)).toBe('网站返回错误（HTTP 404）');
    expect(failureText(FailureReason.JS_QUOTA_EXHAUSTED)).toBe('今日 JS 配额已用完');
    const nextFetchTime = timestampFromMs(Date.parse('2026-10-01T14:15:00Z'));
    const asked = (httpStatus: number) => create(PreviewFetchSchema, { httpStatus, nextFetchTime });
    expect(openFailureText(FailureReason.RATE_LIMITED, asked(0))).toBe(
      `要隔一会儿才能再打开这个网站，${when(nextFetchTime)} 以后可以`,
    );
    expect(openFailureText(FailureReason.RATE_LIMITED, asked(429))).toBe('网站要求放慢，稍后再试');
    expect(watchState({ state: Watch_State.PAUSED, pauseReason: Watch_PauseReason.BROKEN_TOO_LONG }).label).toBe(
      '失效太久，已暂停',
    );
    expect(healthGroup(watch('a', { state: Watch_State.BROKEN }))).toBe('broken');
    expect(healthGroup(watch('a', { health: { lastFailure: FailureReason.ROBOTS_DISALLOWED } }))).toBe('robots');
    expect(healthGroup(watch('a'))).toBeNull();
    expect(values({ previousValue: '', currentValue: 'InStock' })).toBe('（无） → InStock');
    expect(hostOf('https://x.example.com:8443/a')).toBe('x.example.com:8443');
  });

  it('says a change in one line: the rule, then its values or the first new line', () => {
    const lines = change('a', '0mvg000000000001');
    expect(changeText(lines)).toBe('新增 1 行，删除 1 行 · Price 80');
    expect(changeText({ ...lines, summary: '数值变小了', previousValue: '100', currentValue: '80' })).toBe(
      '数值变小了 · 100 → 80',
    );
    expect(changeText({ ...lines, summary: '画面变了', diffLines: [] })).toBe('画面变了');
  });
});
