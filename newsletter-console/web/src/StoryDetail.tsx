/** One story in the feed's window: its picture or chart, the whole text, and where each part of it comes from. */
import { useQuery } from '@tanstack/react-query';
import { Detail } from '@ziyixi/ui-charts/react';
import { Button } from '@ziyixi/ui-kit';
import type { Edition, EditionReference, EditionSection } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import { editionQuery } from './api.ts';
import { Art } from './Art.tsx';
import { originWords, publishedDay, subjectColour, subjectStyle, type Story } from './feed.ts';
import { accessScope, hostOf, issueDate, sectionKind, webUrl } from './format.ts';
import { issueHref } from './route.ts';
import { drawable, StoryChart } from './StoryChart.tsx';

/** The issue and the place in it that a story's short name gives (feed.ts `storyId`). */
export function storyPlace(id: string): { edition: string; index: number } | null {
  const [, edition, place] = /^([A-Za-z0-9_-]{1,128})\.([1-9]\d{0,2})$/.exec(id) ?? [];
  return edition === undefined ? null : { edition: `editions/${edition}`, index: Number(place) - 1 };
}

function Sources({ section, edition }: { section: EditionSection; edition: Edition }) {
  const cited = new Set((section.paragraphs ?? []).flatMap((paragraph) => paragraph.reference_numbers ?? []));
  const shown = (edition.references ?? []).filter(({ number }) => number !== undefined && cited.has(number));
  if (shown.length === 0) return null;
  return (
    <>
      <h3>来源</h3>
      <ul className="story-sources">
        {shown.map((reference) => (
          <Source key={reference.number} reference={reference} />
        ))}
      </ul>
    </>
  );
}

function Source({ reference }: { reference: EditionReference }) {
  const href = webUrl(reference.url);
  const title = reference.title || hostOf(reference.url) || '未命名来源';
  const meta = [hostOf(reference.url), publishedDay(reference), accessScope(reference.access_scope)].filter(Boolean);
  return (
    <li>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer">
          {title}
        </a>
      ) : (
        <span>{title}</span>
      )}
      <span className="muted small">{meta.join('，')}</span>
    </li>
  );
}

/** The picture or the chart, and the text as far as it is read. */
function StoryText({ id, section }: { id: string; section: EditionSection }) {
  const { source, date } = originWords(section);
  return (
    <>
      <p className="story-meta">
        <span className="story-kind">{sectionKind(section.kind)}</span>
        <span>{[source, date].filter(Boolean).join('，')}</span>
      </p>
      {drawable(section.chart) ? (
        <StoryChart key={id} chart={section.chart} colour={subjectColour(section.kind)} />
      ) : (
        <div className="story-banner">
          <Art kind={section.kind} seed={section.heading ?? ''} />
        </div>
      )}
      {(section.paragraphs ?? []).map((paragraph, index) => (
        <p key={index} className="story-text">
          {paragraph.text}
        </p>
      ))}
      {section.limitations ? <p className="muted small">还不确定的：{section.limitations}</p> : null}
    </>
  );
}

function StepButton({
  to,
  onOpen,
  children,
}: {
  to: Story | undefined;
  onOpen: (story: Story) => void;
  children: string;
}) {
  return (
    <Button disabled={to === undefined} onClick={() => to && onOpen(to)}>
      {children}
    </Button>
  );
}

interface StoryWindowProps {
  /** The story's short name, from the address. */
  readonly id: string;
  /** The same story as the feed has it, before the whole issue is read. */
  readonly listed: Story | undefined;
  readonly before: Story | undefined;
  readonly after: Story | undefined;
  readonly onOpen: (story: Story) => void;
  readonly onClose: () => void;
}

export function StoryWindow({ id, listed, before, after, onOpen, onClose }: StoryWindowProps) {
  const place = storyPlace(id);
  const edition = useQuery({ ...editionQuery(place?.edition ?? ''), enabled: place !== null });
  const whole = edition.data?.sections?.[place?.index ?? -1];
  const section = whole ?? listed?.section;
  if (section === undefined) {
    return (
      <Detail title="这一条" onClose={onClose}>
        <p className="pc-detail-lead">{edition.isFetching ? '正在读取…' : '这一条读不到，它可能不在这一期里。'}</p>
      </Detail>
    );
  }
  return (
    <Detail title={section.heading ?? '未命名的一条'} onClose={onClose}>
      <div className="story-window" style={subjectStyle(section.kind)}>
        <StoryText id={id} section={section} />
        {whole && edition.data ? <Sources section={whole} edition={edition.data} /> : null}
        {edition.isError && whole === undefined ? <p className="notice">全文和来源暂时读不到，稍后再打开。</p> : null}
        <div className="story-foot">
          <a href={issueHref(place?.edition)}>读 {issueDate(listed?.date ?? edition.data?.issue_date)}整期</a>
          <span>
            <StepButton to={before} onOpen={onOpen}>
              上一条
            </StepButton>
            <StepButton to={after} onOpen={onOpen}>
              下一条
            </StepButton>
          </span>
        </div>
      </div>
    </Detail>
  );
}
