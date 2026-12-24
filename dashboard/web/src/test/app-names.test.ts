import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REGISTRY } from '../../../worker/src/registry.ts';

// One app has one name on every page: the app switcher's (packages/ui-shell). Its directory's name stays in the code.
const root = join(import.meta.dirname, '..');
const OTHER =
  /\b(?:Todofy|Mail Hero|Mailsort|Tasks|Storage|Fleet|Watch|Model Router|Router|Recall|Personal MCP)\b|Newsletter(?! 引擎)|邮件(?:收取|摘要|分拣)/;
const CHINESE = /[\u4e00-\u9fff]/;
const COMMENT = /^\s*(?:\/\/|\/?\*|\{\/\*).*$|\s\/\/ .*$/;

describe('the names of the apps', () => {
  it('uses no second name for an app in a text of the page', () => {
    const shipped = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
      (path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$|^test[/\\]/.test(path),
    );
    expect(shipped.length).toBeGreaterThan(50);
    const said = shipped.flatMap((path) =>
      readFileSync(join(root, path), 'utf8')
        .split('\n')
        .map((line, index) => ({ at: `${path}:${String(index + 1)}`, text: line.replace(COMMENT, '') }))
        .filter(({ text }) => CHINESE.test(text) && OTHER.test(text)),
    );
    expect(said).toEqual([]);
  });
  it('uses none in an error card either', () => {
    const said = REGISTRY.signals.filter((card) =>
      [card.name, card.loss_text, card.owner_step, card.note].some((text) => OTHER.test(text ?? '')),
    );
    expect(said.map(({ source, code }) => `${source} ${code}`)).toEqual([]);
  });
});
