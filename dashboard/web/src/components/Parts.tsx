import { Panel } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useState, type ReactNode } from 'react';

/** One table or form under a first screen. */
export interface Part {
  readonly id: string;
  readonly label: string;
  readonly body: ReactNode;
}

/**
 * 明细: what a page has under its first screen, one part shown at a time. The others stay mounted, so a half-filled form
 * or a chosen order is still there on the way back.
 */
export function Parts({ parts, first }: { parts: readonly Part[]; first: string }) {
  const [shown, setShown] = useState(first);
  return (
    <Panel
      title="明细"
      aside={
        <Segmented
          label="明细"
          options={parts.map(({ id, label }) => ({ value: id, label }))}
          value={shown}
          onChange={setShown}
        />
      }
    >
      {parts.map(({ id, body }) => (
        <div key={id} hidden={id !== shown}>
          {body}
        </div>
      ))}
    </Panel>
  );
}
