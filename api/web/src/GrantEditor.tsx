import type { Directory, DirectoryApp } from '@ziyixi/proto/api/ui/v1/program_pb';
import { Checkbox, Segmented, Tag } from '@ziyixi/ui-kit';
import {
  countsOf,
  danger,
  dangerous,
  levelOf,
  shortName,
  withLevel,
  withMethod,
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

function AppRow({ app, grant, onChange }: EditorProps & { app: DirectoryApp }) {
  const { reads, changes, pageOnly } = countsOf(app);
  const alone = dangerous(app);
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
      {alone.length === 0 ? null : (
        <div className="grant-alone">
          {alone.map((method) => (
            <Checkbox
              key={method.method}
              checked={grant.methods.includes(method.method)}
              onChange={(wanted) => onChange(withMethod(grant, method.method, wanted))}
            >
              <span title={method.summary}>
                {danger(method)}：{shortName(method.method)}
              </span>
            </Checkbox>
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
