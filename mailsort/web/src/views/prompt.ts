/** The current base prompt and personal rules, edited without rebuilding the settings page. */
import { create } from '@ziyixi/proto/protobuf';
import { ClassificationPromptSchema, type ClassificationPrompt } from '@ziyixi/proto/mailsort/ui/v2/prompt_pb';
import { api, errorMessage, newRequestId, withRetry } from '../api.ts';
import { card } from '../components.ts';
import { el, kitButton, textField } from '@ziyixi/ui-dom';
import { when } from '../format.ts';

const MAX_PROMPT_BYTES = 12 * 1024;
const encoder = new TextEncoder();

export interface PromptCard {
  readonly box: HTMLElement;
  /** Shown (again): reads the saved text, unless that would replace what the owner typed and did not save. */
  readonly show: () => void;
}

/** What keeps the two texts from being saved, '' when nothing does. */
function invalidIn(baseText: string, bytes: number): string {
  if (baseText.trim() === '') return '基础提示词不能为空。';
  return bytes > MAX_PROMPT_BYTES ? '两段文本合计最多 12 KiB（UTF-8），请缩短后保存。' : '';
}

function stateOf(saved: ClassificationPrompt | null, loading: boolean, dirty: boolean): string {
  // Also over the text of an earlier visit: it takes no typing until it has been read again.
  if (loading) return '正在读取提示词…';
  if (saved === null) return '';
  if (dirty) return '有未保存的修改。';
  return saved.updateTime === undefined ? '当前为默认内容，尚未保存。' : `上次保存 ${when(saved.updateTime)}`;
}

function editor(personal: HTMLTextAreaElement, base: HTMLTextAreaElement, below: readonly HTMLElement[]): HTMLElement {
  const box = card(
    '分类提示词',
    '',
    el('p', { class: 'hint' }, '这两段文本会原样发送给所选分类引擎。保存对下一批生效，不会自动重判已分类邮件。'),
    el(
      'div',
      { class: 'prompt-editor' },
      textField(personal, { label: '个人规则' }),
      el('details', { class: 'prompt-core' }, el('summary', {}, '基础提示词'), textField(base)),
      ...below,
    ),
  );
  box.classList.add('prompt-card');
  return box;
}

/** One for the life of the page (app.ts), so that a look at another tab does not lose unsaved text. */
export function promptCard(): PromptCard {
  let saved: ClassificationPrompt | null = null;
  let busy = false;
  let saving = false;
  let reloadAvailable = false;
  const personal = el('textarea', { id: 'classification-personal-rules', rows: '8', spellcheck: 'false' });
  const base = el('textarea', {
    id: 'classification-base-text',
    rows: '14',
    spellcheck: 'false',
    'aria-label': '基础提示词',
  });
  const state = el('p', { class: 'hint', role: 'status' });
  const size = el('p', { class: 'meta' });
  const validation = el('p', { class: 'hint warn', role: 'status', hidden: true });
  const feedback = el('p', { class: 'hint', role: 'status', hidden: true });
  const reloadHint = el('p', { class: 'hint', hidden: true }, '重新加载会替换当前未保存的内容。');
  const save = kitButton('保存', () => void persist(), { kind: 'primary' });
  const reload = kitButton('重新加载', () => void load(), { hidden: true });

  const changed = () => saved !== null && (base.value !== saved.baseText || personal.value !== saved.personalRules);
  // Another app of the suite, or a closed tab, ends the page and the text with it: the browser asks first.
  const askFirst = (event: Event) => event.preventDefault();

  const paint = () => {
    const dirty = changed();
    if (dirty) window.addEventListener('beforeunload', askFirst);
    else window.removeEventListener('beforeunload', askFirst);
    const bytes = encoder.encode(base.value).byteLength + encoder.encode(personal.value).byteLength;
    const invalid = saved === null ? '' : invalidIn(base.value, bytes);
    personal.readOnly = busy || saved === null;
    base.readOnly = busy || saved === null;
    save.disabled = busy || saved === null || invalid !== '' || (!dirty && saved.updateTime !== undefined);
    save.textContent = saving ? '保存中…' : '保存';
    reload.hidden = !reloadAvailable;
    reload.disabled = busy;
    reloadHint.hidden = !reloadAvailable || !dirty;
    size.textContent = `${String(bytes)} / ${String(MAX_PROMPT_BYTES)} 字节（UTF-8）`;
    validation.textContent = invalid;
    validation.hidden = invalid === '';
    state.textContent = stateOf(saved, busy && !saving, dirty);
  };

  const fail = (prefix: string, error: unknown) => {
    feedback.textContent = `${prefix}：${errorMessage(error)}`;
    feedback.className = 'hint warn';
    feedback.hidden = false;
    reloadAvailable = true;
  };

  const load = async () => {
    if (busy) return;
    busy = true;
    feedback.hidden = true;
    paint();
    try {
      saved = await api.getClassificationPrompt({ name: 'classificationPrompt' });
      base.value = saved.baseText;
      personal.value = saved.personalRules;
      reloadAvailable = false;
    } catch (error) {
      fail('提示词读取失败', error);
    }
    busy = false;
    paint();
  };

  const persist = async () => {
    if (save.disabled || saved === null) return;
    const classificationPrompt = create(ClassificationPromptSchema, {
      name: 'classificationPrompt',
      baseText: base.value,
      personalRules: personal.value,
      etag: saved.etag,
    });
    const requestId = newRequestId();
    busy = true;
    saving = true;
    feedback.hidden = true;
    paint();
    try {
      saved = await withRetry(() =>
        api.updateClassificationPrompt({
          classificationPrompt,
          updateMask: { paths: ['base_text', 'personal_rules', 'etag'] },
          requestId,
        }),
      );
      reloadAvailable = false;
      feedback.textContent = '已保存，从下一批开始使用。';
      feedback.className = 'hint';
      feedback.hidden = false;
    } catch (error) {
      fail('提示词未保存', error);
    }
    busy = false;
    saving = false;
    paint();
  };

  for (const field of [personal, base])
    field.addEventListener('input', () => {
      feedback.hidden = true;
      paint();
    });

  const actions = el('div', { class: 'actions' }, save, reload);
  return {
    box: editor(personal, base, [size, validation, state, feedback, reloadHint, actions]),
    show: () => {
      if (!changed()) void load();
    },
  };
}
