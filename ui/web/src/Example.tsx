import { Button, Tabs, useKit } from '@ziyixi/ui-kit';
import { Copy } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { Example } from './docs/types.ts';
import { formatHtml } from './html.ts';

type Language = 'react' | 'html';

/** A block of code that scrolls on its own and copies with one button. */
export function CodeBlock({ code, label }: { code: string; label: string }) {
  const { toast } = useKit();
  const copy = () => {
    navigator.clipboard.writeText(code).then(
      () => toast({ message: '已复制', tone: 'ok' }),
      () => toast({ message: '没能复制，请手动选中', tone: 'danger' }),
    );
  };
  return (
    <div className="code">
      <pre className="code-text" tabIndex={0} role="region" aria-label={label}>
        <code>{code}</code>
      </pre>
      <div className="code-copy">
        <Button size="s" kind="quiet" icon={<Copy />} onClick={copy}>
          复制
        </Button>
      </div>
    </div>
  );
}

/**
 * One example: the live component on its stage, and under it the code that writes it: React as an app writes it, or
 * the HTML the kit drew (read from the stage, and read again whenever the example changes while it is shown).
 */
export function ExampleView({ example }: { example: Example }) {
  const id = useId();
  const stage = useRef<HTMLDivElement>(null);
  const [language, setLanguage] = useState<Language>('react');
  const [html, setHtml] = useState('');
  const { Demo } = example;

  useEffect(() => {
    const node = stage.current;
    if (language !== 'html' || node === null) return undefined;
    const observer = new MutationObserver(() => setHtml(formatHtml(node)));
    observer.observe(node, { subtree: true, childList: true, attributes: true, characterData: true });
    return () => observer.disconnect();
  }, [language]);

  const choose = (next: Language) => {
    if (next === 'html' && stage.current) setHtml(formatHtml(stage.current));
    setLanguage(next);
  };

  return (
    <section className="example" aria-labelledby={`${id}-title`}>
      <h3 className="example-title" id={`${id}-title`}>
        {example.title}
      </h3>
      {example.note === undefined ? null : <p className="example-note">{example.note}</p>}
      <div className="example-frame">
        <div className="example-stage" data-layout={example.layout ?? 'row'} ref={stage}>
          <Demo />
        </div>
        <div className="example-code">
          <Tabs
            label={`${example.title}的代码`}
            id={`${id}-code`}
            options={[
              { value: 'react', label: 'React' },
              { value: 'html', label: 'HTML' },
            ]}
            value={language}
            onChange={choose}
          />
          {(['react', 'html'] as const).map((panel) => (
            <div
              key={panel}
              role="tabpanel"
              id={`${id}-code-${panel}-panel`}
              aria-labelledby={`${id}-code-${panel}`}
              hidden={panel !== language}
            >
              {panel === language ? (
                <CodeBlock
                  code={panel === 'react' ? example.code : html}
                  label={`${example.title}的 ${panel === 'react' ? 'React' : 'HTML'} 代码`}
                />
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
