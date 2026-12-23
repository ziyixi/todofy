import type { Directory, DirectoryApp, DirectoryMethod } from '@ziyixi/proto/api/ui/v1/program_pb';
import { Checkbox, Segmented, Tag } from '@ziyixi/ui-kit';
import { useState } from 'react';
import {
  countsOf,
  danger,
  dangerous,
  levelOf,
  shortName,
  someOf,
  withLevel,
  withMethods,
  type Granted,
  type Level,
} from './grants.ts';

const LEVELS: readonly { value: Level; label: string }[] = [
  { value: 'none', label: '不开' },
  { value: 'read', label: '只看' },
  { value: 'change', label: '看和改' },
];

interface EditorProps {
  grant: Granted;
  onChange: (grant: Granted) => void;
}

interface OneProps extends EditorProps {
  /** The methods one box opens. */
  methods: readonly DirectoryMethod[];
  says: string;
  /** The methods' own names, for who writes the program. */
  names: string;
}

function One({ methods, says, names, grant, onChange }: OneProps) {
  return (
    <Checkbox
      checked={methods.every(({ method }) => grant.methods.includes(method))}
      onChange={(wanted) => onChange(withMethods(grant, methods, wanted))}
    >
      <span className="grant-one">
        {says}
        <span className="quiet">{names}</span>
      </span>
    </Checkbox>
  );
}

function AppRow({ app, grant, onChange }: EditorProps & { app: DirectoryApp }) {
  const { reads, changes, pageOnly } = countsOf(app);
  const alone = dangerous(app);
  // What the program came with, so that the box stays when it is unticked.
  const [some] = useState(() => someOf(app, grant));
  const counts = [`看 ${String(reads)} 项`, `改 ${String(changes)} 项`];
  if (pageOnly > 0) counts.push(`${String(pageOnly)} 项只能在网页上做`);
  return (
    <li className="grant-app">
      <div className="grant-head">
        <div>
          <strong>{app.title}</strong> {app.personal ? <Tag tone="warn">私人内容</Tag> : null}
          <p className="quiet">{counts.join(' · ')}</p>
        </div>
        <Segmented
          size="s"
          label={`${app.title} 开到哪一步`}
          options={changes === 0 ? LEVELS.slice(0, 2) : LEVELS}
          value={levelOf(grant, app.app)}
          onChange={(level) => onChange(withLevel(grant, app.app, level))}
        />
      </div>
      {alone.length + some.length === 0 ? null : (
        <div className="grant-alone">
          {some.length === 0 ? null : (
            <One
              methods={some}
              says={`不开整个应用，单独开的 ${String(some.length)} 项`}
              names={some.map(({ method }) => shortName(method)).join('、')}
              grant={grant}
              onChange={onChange}
            />
          )}
          {alone.map((method) => (
            <One
              key={method.method}
              methods={[method]}
              says={method.explanation}
              names={`${danger(method) ?? ''} · ${shortName(method.method)}`}
              grant={grant}
              onChange={onChange}
            />
          ))}
        </div>
      )}
    </li>
  );
}

/** What a program may do, app by app; what cannot be taken back is ticked one by one. */
export function GrantEditor({ directory, grant, onChange }: EditorProps & { directory: Directory }) {
  return (
    <ul className="grants">
      {directory.apps.map((app) => (
        <AppRow key={app.app} app={app} grant={grant} onChange={onChange} />
      ))}
    </ul>
  );
}
