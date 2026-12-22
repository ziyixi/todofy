import { useState, type ReactNode } from 'react';
import { LinkButton } from '@ziyixi/ui-kit';
import { ChevronLeft, ChevronRight, Paperclip } from 'lucide-react';
import { Message_DeliveryState, Message_ParseState, type Message } from '@ziyixi/proto/mailhero/ui/v2/message_pb';
import { Legend } from '@ziyixi/ui-charts/react';
import { enumName, timeOf } from '../api/client';
import { messageParseNotice, messageSubject } from '../components/messageDisplay';
import { senderName, shortWhen, shownLetters, type Letter, type LetterGroup } from '../components/letters';
import { Button, Status } from '../components/UI';

/** Only what is out of the ordinary: a letter that is readable and on its way says nothing about it. */
function LetterState({ message }: { message: Message }) {
  if (messageParseNotice(message) !== null)
    return <Status state={enumName(Message_ParseState, message.parseState)} kind="parse" />;
  const state = message.deliveryState;
  if (state !== Message_DeliveryState.RETRY_WAIT && state !== Message_DeliveryState.FAILED) return null;
  return <Status state={enumName(Message_DeliveryState, state)} />;
}

function LetterRow({
  letter: { message, note },
  now,
  open,
  onOpen,
}: {
  letter: Letter;
  now: number;
  open: boolean;
  onOpen: () => void;
}) {
  const sender = senderName(message);
  return (
    <button
      type="button"
      className="letter"
      data-unread={message.read ? undefined : ''}
      aria-current={open ? 'true' : undefined}
      onClick={onOpen}
    >
      <span className="avatar" aria-hidden="true">
        {sender.charAt(0)}
      </span>
      <span className="letter-main">
        <span className="letter-top">
          <span className="letter-who">{sender}</span>
          {message.hasAttachments && <Paperclip size={13} aria-label="有附件" />}
          <time>{shortWhen(timeOf(message.receiveTime), now)}</time>
        </span>
        <span className="letter-brief">{note?.brief || messageSubject(message)}</span>
        <LetterState message={message} />
      </span>
    </button>
  );
}

function Group({
  group,
  now,
  openName,
  onOpen,
}: {
  group: LetterGroup;
  now: number;
  openName: string | null;
  onOpen: (name: string) => void;
}) {
  const [all, setAll] = useState(false);
  const letters = all ? group.letters : shownLetters(group, openName);
  const rest = group.letters.length - letters.length;
  return (
    <section className="letter-group" aria-label={group.title}>
      {group.title !== undefined && (
        <h2>
          <Legend items={[{ name: group.title, colour: group.colour ?? 'neutral' }]} />
          <span className="letter-count">{group.letters.length} 封</span>
        </h2>
      )}
      {letters.map((letter) => (
        <LetterRow
          key={letter.message.name}
          letter={letter}
          now={now}
          open={letter.message.name === openName}
          onOpen={() => onOpen(letter.message.name)}
        />
      ))}
      {rest > 0 && (
        <p className="letter-rest">
          <LinkButton onClick={() => setAll(true)}>还有 {rest} 封</LinkButton>
        </p>
      )}
    </section>
  );
}

/** The steps to the neighbouring pages that exist. */
export interface Paging {
  readonly previous: (() => void) | undefined;
  readonly next: (() => void) | undefined;
}

/** The letters by tier; `children` stands in for them while they load, fail or are none. */
export function LetterList({
  groups,
  now,
  openName,
  onOpen,
  paging,
  children,
}: {
  groups: readonly LetterGroup[];
  now: number;
  openName: string | null;
  onOpen: (name: string) => void;
  paging: Paging;
  children?: ReactNode;
}) {
  return (
    <div className="pc-card letter-list">
      {children}
      {groups.map((group) => (
        <Group key={group.id} group={group} now={now} openName={openName} onOpen={onOpen} />
      ))}
      {(paging.previous ?? paging.next) && (
        <div className="pagination">
          <Button variant="quiet" disabled={!paging.previous} onClick={paging.previous}>
            <ChevronLeft size={16} /> 上一页
          </Button>
          <span>每页 100 封</span>
          <Button variant="quiet" disabled={!paging.next} onClick={paging.next}>
            下一页 <ChevronRight size={16} />
          </Button>
        </div>
      )}
    </div>
  );
}
