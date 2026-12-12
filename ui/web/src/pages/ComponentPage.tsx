import { EmptyState, KitIcon } from '@ziyixi/ui-kit';
import { DOCS } from '../docs/index.ts';
import type { ComponentDoc } from '../docs/types.ts';
import { CodeBlock, ExampleView } from '../Example.tsx';
import type { ComponentEntry } from '../registry.ts';
import { PageNav } from './PageNav.tsx';

/** The lines an app adds to draw this component. */
export function importCode(entry: ComponentEntry): string {
  const lines = ["import '@ziyixi/ui-tokens/tokens.css';", "import '@ziyixi/ui-kit/kit.css';"];
  if (entry.react.length > 0) lines.push(`import { ${entry.react.join(', ')} } from '@ziyixi/ui-kit';`);
  if (entry.react.includes('useKit')) lines.push('', '// 应用根部包一层：<KitProvider><App /></KitProvider>');
  return lines.join('\n');
}

function Codes({ names, none }: { names: string[]; none: string }) {
  if (names.length === 0) return <span className="facts-none">{none}</span>;
  return (
    <>
      {names.map((name) => (
        <code key={name}>{name}</code>
      ))}
    </>
  );
}

function Facts({ entry }: { entry: ComponentEntry }) {
  return (
    <dl className="facts">
      <div>
        <dt>样式类</dt>
        <dd>
          <Codes names={entry.css} none="无" />
        </dd>
      </div>
      <div>
        <dt>React</dt>
        <dd>
          <Codes names={entry.react} none="无，直接写样式类" />
        </dd>
      </div>
      {entry.dom.length > 0 ? (
        <div>
          <dt>ui-dom</dt>
          <dd>
            <Codes names={entry.dom} none="" />
          </dd>
        </div>
      ) : null}
      <div>
        <dt>Mac</dt>
        <dd>
          <Codes names={entry.mac} none="还没有" />
        </dd>
      </div>
    </dl>
  );
}

function Guidance({ doc }: { doc: ComponentDoc }) {
  return (
    <section className="guide" aria-label="用法">
      <div className="guide-col" data-kind="do">
        <h2 className="section-title">什么时候用</h2>
        <ul className="guide-list">
          {doc.use.map((line) => (
            <li key={line}>
              <KitIcon name="check" />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="guide-col" data-kind="dont">
        <h2 className="section-title">不要这样</h2>
        <ul className="guide-list">
          {doc.avoid.map((line) => (
            <li key={line}>
              <KitIcon name="close" />
              <span>{line}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Props({ doc }: { doc: ComponentDoc }) {
  if (doc.props.length === 0) return null;
  return (
    <section className="section" aria-labelledby="props-title">
      <h2 className="section-title" id="props-title">
        属性
      </h2>
      {doc.props.map((group) => (
        <div className="props" key={group.component}>
          <h3 className="props-name">
            <code>{group.component}</code>
          </h3>
          <div className="scroll-x" role="region" aria-label={`${group.component} 的属性`} tabIndex={0}>
            <table className="pc-table">
              <thead>
                <tr>
                  <th scope="col">名字</th>
                  <th scope="col">类型</th>
                  <th scope="col">默认</th>
                  <th scope="col">说明</th>
                </tr>
              </thead>
              <tbody>
                {group.rows.map((row) => (
                  <tr key={row.name}>
                    <td>
                      <code>{row.name}</code>
                    </td>
                    <td className="props-type">{row.type}</td>
                    <td>{row.default ?? '—'}</td>
                    <td>{row.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
    </section>
  );
}

function Notes({ title, lines }: { title: string; lines: string[] }) {
  return (
    <section className="section" aria-label={title}>
      <h2 className="section-title">{title}</h2>
      <ul className="notes">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}

/** One component: its registry line, live examples with code, when to use it, its props and its keyboard. */
export function ComponentPage({ entry }: { entry: ComponentEntry }) {
  const doc = DOCS[entry.id];
  return (
    <article className="page">
      <header className="page-head">
        <p className="page-eyebrow">组件 · {entry.group}</p>
        <h1 className="page-title">{entry.name}</h1>
        <p className="page-lead">{entry.summary}</p>
        <Facts entry={entry} />
      </header>
      {doc === undefined ? (
        <EmptyState title="这一页还没写" hint="组件登记了，但还没有示例。" />
      ) : (
        <>
          <section className="section" aria-labelledby="examples-title">
            <h2 className="section-title" id="examples-title">
              示例
            </h2>
            {doc.examples.map((example) => (
              <ExampleView key={example.title} example={example} />
            ))}
          </section>
          <Guidance doc={doc} />
          <Props doc={doc} />
          <Notes title="键盘与读屏" lines={doc.access} />
          {doc.markup === undefined ? null : <Notes title="没有 React 的页面" lines={[doc.markup]} />}
        </>
      )}
      <section className="section" aria-labelledby="import-title">
        <h2 className="section-title" id="import-title">
          引入
        </h2>
        <CodeBlock code={importCode(entry)} label="引入代码" />
      </section>
      <PageNav current={`#/components/${entry.id}`} />
    </article>
  );
}
