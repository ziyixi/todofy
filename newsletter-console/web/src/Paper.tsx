/** The newest issue as a card: its first headline large, the others under it with the form each was written in. */
import type { Edition, StoryOutcome } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import { Panel } from '@ziyixi/ui-charts/react';
import { disposition, editionKind, issueDate } from './format.ts';
import { issueHref, issuesHref } from './route.ts';

/** The headlines a card of this height holds under the first one. */
const LISTED = 6;

function Headlines({ topics, stories }: { topics: readonly string[]; stories: readonly StoryOutcome[] }) {
  const forms = new Map(stories.map((story) => [story.title, disposition(story.disposition)]));
  const rest = topics.slice(1);
  // One more than fits gives up its line to say how many there are.
  const shown = rest.length > LISTED ? rest.slice(0, LISTED - 1) : rest;
  if (rest.length === 0) return null;
  return (
    <ul className="paper-topics" aria-label="本期其他条目">
      {shown.map((topic, index) => (
        <li key={index}>
          <span title={topic}>{topic}</span>
          <span className="paper-form">{forms.get(topic) ?? ''}</span>
        </li>
      ))}
      {shown.length < rest.length ? <li className="paper-form">还有 {rest.length - shown.length} 条</li> : null}
    </ul>
  );
}

export function Paper({ edition, stories }: { edition: Edition | undefined; stories: readonly StoryOutcome[] }) {
  const past = <a href={issuesHref()}>往期</a>;
  if (edition === undefined) {
    return (
      <Panel title="最新一期" note="还没有期刊" span={5} aside={past}>
        <p className="muted">第一期写好后，这里显示它的标题和条目。</p>
      </Panel>
    );
  }
  const topics = edition.topics ?? [];
  const kind = edition.kind === undefined || edition.kind === 'daily' ? '' : ` · ${editionKind(edition.kind)}`;
  return (
    <Panel
      title="最新一期"
      note={`${issueDate(edition.issue_date, true)} · ${topics.length} 条${kind}`}
      span={5}
      aside={
        <span className="panel-links">
          {past}
          <a className="pc-btn" data-kind="primary" data-size="s" href={issueHref(edition.name)}>
            读这一期
          </a>
        </span>
      }
    >
      <h3 className="paper-title">{topics[0] ?? edition.title ?? edition.subject ?? '未命名期刊'}</h3>
      <Headlines topics={topics} stories={stories} />
    </Panel>
  );
}
