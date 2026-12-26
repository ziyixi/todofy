/**
 * The launcher page (../../docs/design.md §10): one screen, mobile first. A search box that filters as you type and
 * opens the best match on Enter (with a typed path passed through), the list with copy, edit, delete and restore, an
 * edit form, a toast with 撤销 after every change (and after a form is closed with something typed in it), and import
 * and export as JSON Lines. /_/k/<key> (where a short link sends the owner for a key that does not resolve) opens the
 * form for that key.
 *
 * Plain DOM, no framework: text is only ever set as text (never HTML), and the page talks only to its own API
 * (api.ts). Undo is the API's own: a create is undone by DeleteLink, an edit by RollbackLink to the revision before,
 * a delete by UndeleteLink.
 */
import { Link_Visibility, type Link } from '@ziyixi/proto/links/ui/v1/link_pb';
import {
  checkbox,
  dateField,
  el,
  kitButton,
  kitLink,
  selectField,
  textField,
  toast,
  toastRegion,
  typing,
  type KitButtonKind,
  type ToastTone,
} from '@ziyixi/ui-dom';
import { mountAppSwitcher } from '@ziyixi/ui-shell';
import { api, ApiError, conflictLink, errorMessage, listAll, newRequestId, withRetry } from './api.ts';
import {
  asciiLower,
  exportName,
  formValues,
  importChunks,
  importSummary,
  isDeleted,
  isExpired,
  isNewKey,
  keyOf,
  linkFields,
  mergeValues,
  parseQuery,
  rank,
  sameValues,
  shortPath,
  targetProblem,
  type FormValues,
  type LinkFields,
  type SkippedLine,
} from './launcher.ts';

/** The most rows the list renders at once; the search box narrows the rest. */
export const ROWS_SHOWN = 200;

/** What the page needs from the browser, replaceable in tests. */
export interface Host {
  readonly now: () => number;
  readonly navigate: (path: string) => void;
  readonly copy: (text: string) => Promise<void>;
  readonly download: (name: string, text: string) => void;
}

const browserHost: Host = {
  now: () => Date.now(),
  navigate: (path) => window.location.assign(path),
  copy: (text) => navigator.clipboard.writeText(text),
  download: (name, text) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
    const anchor = el('a', { href: url, download: name });
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  },
};

/** A file's text (UTF-8), through FileReader: every browser has it, and so does the test DOM. */
function readText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(typeof reader.result === 'string' ? reader.result : ''));
    reader.addEventListener('error', () => reject(reader.error ?? new Error('read failed')));
    reader.readAsText(file);
  });
}

interface FormState {
  readonly mode: 'create' | 'edit';
  readonly link: Link | null;
  /** What the form started from: a field that differs from it was typed and is not saved. */
  readonly opened: FormValues;
  readonly values: FormValues;
  /** Why the form opened, right under its title. */
  readonly note: readonly (Node | string)[];
}

/** What the form says after someone else changed the link; `both` names the fields changed here and there. */
function conflictText(both: readonly string[]): string {
  const next =
    both.length === 0
      ? '你改的还在，别的已换成最新内容，再按保存就好。'
      : `${both.join('、')}两边都改了，这里留着你写的，再按保存就以你的为准。`;
  return `这个短链接已在别处修改，还没有保存。${next}`;
}

/**
 * A labelled row of the form (the kit's `.pc-form-row`): a text box in the kit's box with its label and hint; a select
 * or a date field, which name themselves, under a caption.
 */
function field(label: string, control: HTMLElement, hint = ''): HTMLElement {
  if (control instanceof HTMLInputElement) return textField(control, hint === '' ? { label } : { label, hint });
  return el(
    'div',
    { class: 'pc-form-row' },
    el('span', { class: 'pc-label' }, label),
    control,
    hint === '' ? null : el('span', { class: 'pc-hint' }, hint),
  );
}

/** The kit's select for a form field: a hidden input named `name` carries the value. */
function select(label: string, name: string, value: string, options: readonly [string, string][]): HTMLElement {
  return selectField({
    label,
    name,
    value,
    options: options.map(([optionValue, optionLabel]) => ({ value: optionValue, label: optionLabel })),
  });
}

function readForm(node: HTMLFormElement): FormValues {
  const value = (name: string) => (node.elements.namedItem(name) as HTMLInputElement | null)?.value ?? '';
  return {
    key: asciiLower(value('key').trim()),
    target: value('target'),
    mode: value('mode') as FormValues['mode'],
    visibility: value('visibility') as FormValues['visibility'],
    description: value('description'),
    tags: value('tags'),
    expire: value('expire'),
  };
}

/** The form's fields after the key: target, path mode, visibility, description, tags and expiry. */
function formFields(values: FormValues): HTMLElement[] {
  return [
    field(
      '目标网址',
      el('input', {
        name: 'target',
        value: values.target,
        inputmode: 'url',
        autocomplete: 'off',
        autocapitalize: 'none',
        spellcheck: 'false',
        placeholder: 'https://',
      }),
    ),
    field(
      '路径',
      select('路径', 'mode', values.mode, [
        ['exact', '精确：不带路径'],
        ['append', '追加：s/名字/路径 接在目标后'],
        ['template', '模板：替换目标中的 {path}'],
      ]),
    ),
    field(
      '可见性',
      select('可见性', 'visibility', values.visibility, [
        ['private', '私有：仅自己可用'],
        ['public', '公开：任何人可用'],
      ]),
    ),
    field('描述', el('input', { name: 'description', value: values.description, maxlength: '500' })),
    field(
      '标签',
      el('input', { name: 'tags', value: values.tags, autocapitalize: 'none', spellcheck: 'false' }),
      '用逗号或空格分隔',
    ),
    field(
      '最后有效日期',
      dateField({
        label: '最后有效日期',
        name: 'expire',
        value: values.expire,
        placeholder: '永不过期',
        clearable: true,
      }),
      '留空则永不过期',
    ),
  ];
}

/** The launcher's state and elements; each section of the page is a method. */
class Launcher {
  private links: Link[] = [];
  /** Whether the last read of the list came through: only then does an empty list mean that there are no links. */
  private loaded = false;
  private showDeleted = false;
  private selected = 0;
  private form: FormState | null = null;
  /** The form whose save is on its way. */
  private saving: FormState | null = null;

  readonly search = el('input', {
    type: 'search',
    id: 'q',
    placeholder: '搜索，或输入短链接名后回车',
    autocomplete: 'off',
    autocapitalize: 'none',
    spellcheck: 'false',
    enterkeyhint: 'go',
    'aria-label': '搜索短链接',
  });
  private readonly createButton = el('button', { type: 'button', class: 'pc-btn', 'data-kind': 'primary' }, '新建');
  private readonly status = el('p', { class: 'status', role: 'status' });
  private readonly formBox = el('section', {
    class: 'form pc-card',
    'data-pad': true,
    hidden: true,
    'aria-label': '编辑短链接',
  });
  private readonly list = el('ul', { class: 'list', 'aria-label': '短链接' });
  private readonly more = el('p', { class: 'more' });
  private readonly deletedToggle = checkbox({
    checked: false,
    text: '显示已删除',
    onChange: (checked) => {
      this.showDeleted = checked;
      void this.load();
    },
  });
  private readonly exportButton = el('button', { type: 'button', class: 'pc-btn' }, '导出');
  private readonly importInput = el('input', {
    type: 'file',
    accept: '.jsonl,.json,.txt,application/json',
    class: 'visually-hidden',
  });
  /** Beside the button that started it: that an import runs, then what it did, until it is closed. */
  private readonly importResult = el('p', { class: 'import', role: 'status' });
  private readonly host: Host;

  constructor(root: HTMLElement, host: Host) {
    this.host = host;
    const brand = el('span', { class: 'pc-switcher' });
    root.replaceChildren(
      // The shared app bar: the app switcher in place of the name, the search box, and 新建 on the right.
      el(
        'header',
        { class: 'pc-appbar top' },
        el(
          'div',
          { class: 'pc-appbar-inner' },
          brand,
          el('div', { class: 'search' }, textField(this.search, { icon: 'search' })),
          el('div', { class: 'pc-appbar-end' }, this.createButton),
        ),
      ),
      el('main', {}, this.status, this.formBox, this.list, this.more),
      el(
        'footer',
        { class: 'footer' },
        this.importResult,
        this.deletedToggle,
        this.exportButton,
        el('label', { class: 'pc-btn' }, '导入', this.importInput),
      ),
      toastRegion(),
    );
    mountAppSwitcher(brand, { current: 'links' });
  }

  // ---- state helpers ---------------------------------------------------------------------------------------------

  private upsert(link: Link): void {
    const key = keyOf(link);
    const others = this.links.filter((item) => keyOf(item) !== key);
    this.links = isDeleted(link) && !this.showDeleted ? others : [...others, link];
  }

  /** The kit's toast; with `undo`, its 撤销 runs it and reports a failure in turn. */
  private showToast(message: string, undo?: () => Promise<void> | void, tone: ToastTone = 'ok'): void {
    if (undo === undefined) {
      toast(message, { tone });
      return;
    }
    toast(message, {
      tone,
      action: {
        label: '撤销',
        run: () => void Promise.resolve(undo()).catch((error: unknown) => this.showError(error)),
      },
    });
  }

  /** Says why an action failed. A refusal that carries the current link puts it in the list, so the next try works. */
  private showError(error: unknown): void {
    const current = conflictLink(error);
    if (current !== null) {
      this.upsert(current);
      this.render();
      if (error instanceof ApiError && error.reason === 'NOT_FOUND' && isDeleted(current))
        return this.showToast(`s/${keyOf(current)} 已在别处删除`, undefined, 'info');
    }
    this.showToast(errorMessage(error), undefined, 'danger');
  }

  /** A read that failed, with 重试: an app on the home screen has no reload of its own. */
  private showFailure(error: unknown, again: () => Promise<void>): void {
    this.status.replaceChildren(
      errorMessage(error),
      kitButton('重试', () => void again(), { size: 's' }),
    );
  }

  // ---- the list ------------------------------------------------------------------------------------------------------

  private results(): Link[] {
    return rank(this.links, this.search.value);
  }

  private render(): void {
    const found = this.results();
    this.selected = Math.min(this.selected, Math.max(0, found.length - 1));
    const query = parseQuery(this.search.value);
    const rows: HTMLElement[] = [];
    if (query.key !== '' && isNewKey(query.key) && !this.links.some((link) => keyOf(link) === query.key)) {
      const offer = el('button', { type: 'button', class: 'pc-btn offer' }, `新建 s/${query.key}`);
      offer.addEventListener('click', () => this.openForm('create', null, query.key));
      rows.push(el('li', { class: 'row create' }, offer));
    }
    found.slice(0, ROWS_SHOWN).forEach((link, index) => rows.push(this.row(link, index === this.selected, query)));
    this.list.replaceChildren(...rows);
    this.more.textContent = found.length > ROWS_SHOWN ? `还有 ${found.length - ROWS_SHOWN} 个，输入以筛选` : '';
    if (this.loaded && found.length === 0 && rows.length === 0)
      this.more.textContent = this.links.length === 0 ? '还没有短链接' : '没有匹配的短链接';
  }

  private row(link: Link, isSelected: boolean, query: { key: string; rest: string }): HTMLElement {
    const key = keyOf(link);
    const now = this.host.now();
    const isPublic = link.visibility === Link_Visibility.PUBLIC;
    const badges = el(
      'span',
      { class: 'badges' },
      el('span', { class: isPublic ? 'badge public' : 'badge' }, isPublic ? '公开' : '私有'),
    );
    if (isExpired(link, now)) badges.append(el('span', { class: 'badge warn' }, '已过期'));
    if (isDeleted(link)) badges.append(el('span', { class: 'badge warn' }, '已删除'));
    const href = shortPath(key, key === query.key ? query.rest : '');
    const open = el(
      'a',
      { class: 'open', href },
      el('span', { class: 'line' }, el('span', { class: 'key' }, key), badges),
      link.description === '' ? null : el('span', { class: 'desc' }, link.description),
      el('span', { class: 'target' }, link.target),
    );
    const actions = el('div', { class: 'actions' });
    const action = (label: string, run: () => Promise<void> | void, kind: KitButtonKind = 'secondary') => {
      const button = kitButton(
        label,
        () => {
          Promise.resolve(run()).catch((error: unknown) => this.showError(error));
        },
        { kind, size: 's' },
      );
      actions.append(button);
      return button;
    };
    if (isDeleted(link)) {
      action('恢复', () => this.restore(link));
    } else {
      action('复制', () => this.copy(key));
      action('编辑', () => this.openForm('edit', link)).classList.add('edit');
      action('删除', () => this.remove(link), 'danger-quiet');
    }
    return el('li', { class: isSelected ? 'row selected' : 'row', 'data-key': key }, open, actions);
  }

  async load(): Promise<void> {
    this.status.textContent = '载入中…';
    try {
      this.links = await listAll(this.showDeleted);
      this.loaded = true;
      this.status.textContent = '';
    } catch (error) {
      this.loaded = false;
      this.showFailure(error, () => this.load());
    }
    this.render();
  }

  /** Brings a row of the list into sight (the test DOM has no layout, and so no scrollIntoView). */
  private reveal(selector: string, block: ScrollLogicalPosition): HTMLElement | null {
    const found = this.list.querySelector<HTMLElement>(selector);
    found?.scrollIntoView?.({ block });
    return found;
  }

  // ---- actions --------------------------------------------------------------------------------------------------------

  private async copy(key: string): Promise<void> {
    const url = `${window.location.origin}/${key}`;
    try {
      await this.host.copy(url);
      this.showToast(`已复制 ${url}`);
    } catch {
      this.showToast(url, undefined, 'info');
    }
  }

  private async remove(link: Link): Promise<void> {
    const requestId = newRequestId();
    const deleted = await withRetry(() => api.deleteLink({ name: link.name, etag: link.etag, requestId }));
    this.upsert(deleted);
    this.render();
    this.showToast(`已删除 s/${keyOf(link)}（30 天内可恢复）`, async () => void (await this.undelete(deleted)));
  }

  private async undelete(link: Link): Promise<Link> {
    const requestId = newRequestId();
    const restored = await withRetry(() => api.undeleteLink({ name: link.name, etag: link.etag, requestId }));
    this.upsert(restored);
    this.render();
    return restored;
  }

  private async restore(link: Link): Promise<void> {
    await this.undelete(link);
    this.showToast(`已恢复 s/${keyOf(link)}`);
  }

  // ---- the form ------------------------------------------------------------------------------------------------------

  private openForm(mode: 'create' | 'edit', link: Link | null, key = '', ...note: (Node | string)[]): void {
    const values = formValues(link, key);
    this.showForm({ mode, link, opened: values, values, note });
    // A reason that brings its own button (恢复它) comes before any field.
    if (note.every((part) => typeof part === 'string')) this.focusForm();
  }

  /** Shows a form, in the place of the one that is open. */
  private showForm(form: FormState): void {
    this.keepDraft();
    this.renderForm(form);
  }

  private focusForm(): void {
    const input = (name: string) => this.formBox.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    const key = input('key');
    (key?.value === '' ? key : input('target'))?.focus();
  }

  /** What stands in the open form when it differs from what the form started with; null when nothing would be lost. */
  private draft(): FormState | null {
    const node = this.formBox.querySelector('form');
    if (this.form === null || node === null) return null;
    const values = readForm(node);
    return sameValues(values, this.form.opened) ? null : { ...this.form, values };
  }

  /** Before the open form goes away unsaved: 撤销 brings it back as it was. A save on its way tells its own end. */
  private keepDraft(): void {
    const draft = this.draft();
    if (draft === null || this.saving === this.form) return;
    this.showToast('已关闭，填的内容没有保存', () => this.reopen(draft), 'info');
  }

  private reopen(draft: FormState): void {
    this.showForm(draft);
    this.focusForm();
  }

  private dismissForm(): void {
    this.keepDraft();
    this.closeForm();
  }

  /** Closes the form; after an edit the page goes back to the link's row, which the form at the top scrolled away. */
  private closeForm(): void {
    const link = this.form?.link ?? null;
    this.form = null;
    this.formBox.hidden = true;
    this.formBox.replaceChildren();
    if (link !== null)
      this.reveal(`[data-key="${keyOf(link)}"]`, 'center')
        ?.querySelector<HTMLElement>('.edit')
        ?.focus({ preventScroll: true });
  }

  /** `problem` is why the last save did not go through, above the buttons. */
  private renderForm(form: FormState, problem = ''): void {
    this.form = form;
    const { mode, values, link, note } = form;
    const keyInput = el('input', {
      name: 'key',
      value: values.key,
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      readonly: mode === 'edit',
    });
    const error = el('p', { class: 'error', role: 'alert' }, problem);
    const save = el('button', { type: 'submit', class: 'pc-btn', 'data-kind': 'primary' }, '保存');
    const cancel = kitButton('取消', () => this.dismissForm());
    const node = el(
      'form',
      { novalidate: true },
      el('h2', {}, mode === 'create' ? '新建短链接' : `编辑 s/${keyOf(link as Link)}`),
      note.length === 0 ? null : el('p', { class: 'note', role: 'alert' }, ...note),
      field('短链接名', keyInput, '小写字母、数字和连字符'),
      ...formFields(values),
      error,
      el('div', { class: 'buttons' }, save, cancel),
    );
    node.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit(node, error, save);
    });
    this.formBox.replaceChildren(node);
    this.formBox.hidden = false;
    if (problem !== '') save.focus();
  }

  private async submit(node: HTMLFormElement, error: HTMLElement, save: HTMLButtonElement): Promise<void> {
    const { form } = this;
    if (form === null) return;
    const values = readForm(node);
    const fields = linkFields(values);
    error.replaceChildren();
    if (fields === null) return void error.append('标签只能用小写字母、数字和连字符，最多 8 个');
    if (form.mode === 'create' && !isNewKey(values.key))
      return void error.append('短链接名只能用小写字母、数字和连字符（不能以连字符开头），且不能是保留名');
    const misplaced = targetProblem(values);
    if (misplaced !== '') return void error.append(misplaced);
    save.disabled = true;
    this.saving = form;
    // Another form, or a new search, may stand there by the time the answer comes: it stays, with what is typed in it.
    const close = () => {
      if (this.form !== form) return;
      this.closeForm();
      if (form.mode === 'create') this.search.value = '';
    };
    try {
      if (form.mode === 'create') await this.create(values.key, fields, close);
      else await this.update(form.link as Link, fields, close);
    } catch (thrown) {
      if (this.form === form) this.handleFormError(thrown, values, error);
      else this.saveFailed({ ...form, values }, thrown);
    } finally {
      save.disabled = false;
      if (this.saving === form) this.saving = null;
    }
  }

  /** A save that failed after its form was closed or replaced: the toast says so and brings the form back. */
  private saveFailed(form: FormState, thrown: unknown): void {
    toast(`s/${form.values.key} 没有保存：${errorMessage(thrown)}`, {
      tone: 'danger',
      action: { label: '重新打开', run: () => this.reopen(form) },
    });
  }

  private async create(key: string, fields: LinkFields, close: () => void): Promise<void> {
    const requestId = newRequestId();
    const created = await withRetry(() => api.createLink({ link: fields, linkId: key, requestId }));
    this.upsert(created);
    close();
    this.render();
    this.showToast(`已创建 s/${key}`, async () => {
      const undoId = newRequestId();
      this.upsert(await withRetry(() => api.deleteLink({ name: created.name, etag: created.etag, requestId: undoId })));
      this.render();
    });
  }

  private async update(link: Link, fields: LinkFields, close: () => void): Promise<void> {
    const requestId = newRequestId();
    const updated = await withRetry(() =>
      api.updateLink({ link: { ...fields, name: link.name, etag: link.etag }, requestId }),
    );
    this.upsert(updated);
    this.render();
    close();
    if (updated.revisionId === link.revisionId) return this.showToast('没有改动', undefined, 'info');
    this.showToast(`已保存 s/${keyOf(link)}`, () => this.rollback(link, updated));
  }

  /** Undoes an edit with the etag of that edit: a change made since (another tab, the phone) is never reverted silently. */
  private async rollback(link: Link, updated: Link): Promise<void> {
    const undoId = newRequestId();
    this.upsert(
      await withRetry(() =>
        api.rollbackLink({ name: link.name, revisionId: link.revisionId, etag: updated.etag, requestId: undoId }),
      ),
    );
    this.render();
  }

  private handleFormError(thrown: unknown, typed: FormValues, error: HTMLElement): void {
    const reason = thrown instanceof ApiError ? thrown.reason : '';
    const current = conflictLink(thrown);
    if (reason === 'LINK_EXISTS' && current !== null && isDeleted(current))
      return void error.append(...this.deletedReason(current, (restored) => this.openRestored(restored)));
    if (current !== null && (reason === 'LINK_DELETED' || reason === 'ETAG_MISMATCH')) {
      this.upsert(current);
      this.render();
      if (reason === 'ETAG_MISMATCH') return this.goOnFrom(current, typed, conflictText);
      return void error.append(
        ...this.deletedReason(current, (restored) => {
          this.goOnFrom(restored, this.draft()?.values ?? typed, (both) =>
            both.length === 0 ? '已恢复，再按保存就好。' : conflictText(both),
          );
        }),
      );
    }
    error.append(errorMessage(thrown));
  }

  /** The open edit goes on from the link as it is now, with what was typed in it. */
  private goOnFrom(current: Link, typed: FormValues, problem: (both: readonly string[]) => string): void {
    const opened = formValues(current);
    const { values, both } = mergeValues(this.form?.opened ?? opened, typed, opened);
    this.renderForm({ mode: 'edit', link: current, opened, values, note: [] }, problem(both));
  }

  /** That a link is deleted, with 恢复它; `then` gets it restored, unless its form was closed or replaced meanwhile. */
  private deletedReason(link: Link, then: (restored: Link) => void): (Node | string)[] {
    const run = async () => {
      const { form } = this;
      restore.disabled = true;
      try {
        const restored = await this.undelete(link);
        if (this.form === form) then(restored);
        else this.showToast(`已恢复 s/${keyOf(link)}`);
      } catch (error) {
        restore.disabled = false;
        this.showError(error);
      }
    };
    const restore = kitButton('恢复它', () => void run(), { size: 's' });
    return [`s/${keyOf(link)} 已删除，30 天内可以恢复。`, restore];
  }

  private openRestored(link: Link): void {
    this.openForm('edit', link, '', '已恢复，可以修改后保存');
  }

  // ---- import and export -------------------------------------------------------------------------------------------------

  private async exportAll(): Promise<void> {
    const lines: string[] = [];
    let pageToken = '';
    do {
      const page = await api.exportLinks({ pageToken });
      lines.push(...page.lines);
      pageToken = page.nextPageToken;
    } while (pageToken !== '');
    this.host.download(exportName(new Date(this.host.now())), lines.map((line) => `${line}\n`).join(''));
    this.showToast(`已导出 ${lines.length} 个短链接`);
  }

  private async importFile(file: File): Promise<void> {
    const chunks = importChunks(await readText(file));
    let created = 0;
    let line = 0;
    let stopped = '';
    const skipped: SkippedLine[] = [];
    this.showImport('正在导入…');
    this.importInput.disabled = true;
    try {
      for (const chunk of chunks) {
        line = chunk.lines[0] ?? 0;
        const requestId = newRequestId();
        const answer = await withRetry(() => api.importLinks({ content: chunk.content, overwrite: false, requestId }));
        created += answer.createdCount;
        for (const { lineNumber, reason } of answer.problems)
          skipped.push({ line: chunk.lines[lineNumber - 1] ?? 0, reason });
      }
    } catch (error) {
      stopped = `导入到第 ${line} 行停下了：${errorMessage(error)}。`;
    }
    this.importInput.disabled = false;
    // Also after a failure: the parts before it are in the store.
    await this.load();
    const done = `${importSummary(created, skipped)}。`;
    this.showImport(
      stopped === '' ? done : `${stopped}${done}再导入一次同一个文件就会接着做，已有的会跳过。`,
      kitLink('关闭', () => this.importResult.replaceChildren()),
    );
  }

  private showImport(...parts: (Node | string)[]): void {
    this.importResult.replaceChildren(...parts);
    this.importResult.scrollIntoView?.({ block: 'nearest' });
  }

  // ---- events --------------------------------------------------------------------------------------------------------------

  private openSelected(): void {
    const query = parseQuery(this.search.value);
    const target = this.results()[this.selected];
    // A name the list does not have may still exist: the list is on its way, failed, or is older than the link. The
    // server knows, and comes back to this page's form (continuation) for a name that is free or deleted.
    const key = target === undefined ? query.key : keyOf(target);
    if (target !== undefined || isNewKey(key)) this.host.navigate(shortPath(key, key === query.key ? query.rest : ''));
  }

  private onSearchKey(event: KeyboardEvent): void {
    // While an input method composes, its keys are its own: Enter takes the word and opens nothing.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      this.openSelected();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const last = Math.min(this.results().length, ROWS_SHOWN) - 1;
      this.selected = Math.max(0, Math.min(last, this.selected + (event.key === 'ArrowDown' ? 1 : -1)));
      this.render();
      this.reveal('.selected', 'nearest');
    } else if (event.key === 'Escape') {
      this.search.value = '';
      this.render();
    }
  }

  private onPageKey(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === '/' && !typing(event)) {
      event.preventDefault();
      this.search.focus();
    } else if (event.key === 'Escape' && this.form !== null) {
      this.dismissForm();
    }
  }

  listen(): void {
    this.search.addEventListener('input', () => {
      this.selected = 0;
      this.render();
    });
    this.search.addEventListener('keydown', (event) => this.onSearchKey(event));
    document.addEventListener('keydown', (event) => this.onPageKey(event));
    // Enter in the search box, or a closed tab, ends the page and a filled form with it: the browser asks first.
    window.addEventListener('beforeunload', (event) => {
      if (this.draft() !== null) event.preventDefault();
    });
    this.createButton.addEventListener('click', () => {
      if (this.draft()?.mode === 'create') return this.focusForm();
      const query = parseQuery(this.search.value);
      this.openForm('create', null, isNewKey(query.key) ? query.key : '');
    });
    this.exportButton.addEventListener('click', () => {
      this.exportAll().catch((error: unknown) => this.showError(error));
    });
    this.importInput.addEventListener('change', () => {
      const file = this.importInput.files?.[0];
      this.importInput.value = '';
      if (file !== undefined) this.importFile(file).catch((error: unknown) => this.showError(error));
    });
  }

  /** /_/k/<key>: the key a short link did not resolve; offer to create it, restore it or edit it. */
  async continuation(): Promise<void> {
    const match = /^\/_\/k\/([^/+]+)/.exec(window.location.pathname);
    if (match === null) return;
    window.history.replaceState(null, '', '/_/');
    const key = asciiLower(decodeURIComponent(match[1] ?? ''));
    if (!isNewKey(key)) {
      this.status.textContent = `s/${key} 不是有效的短链接名`;
      return;
    }
    await this.openKey(key);
  }

  private async openKey(key: string): Promise<void> {
    try {
      const link = await api.getLink({ name: `links/${key}` });
      if (isDeleted(link))
        this.openForm('create', null, key, ...this.deletedReason(link, (restored) => this.openRestored(restored)));
      else if (isExpired(link, this.host.now()))
        this.openForm('edit', link, '', `s/${key} 已过期：修改或清空最后有效日期后保存`);
      else this.openForm('edit', link);
    } catch (error) {
      if (error instanceof ApiError && error.reason === 'NOT_FOUND')
        return this.openForm('create', null, key, `s/${key} 还不存在，可以现在创建`);
      this.showFailure(error, async () => {
        await this.load();
        await this.openKey(key);
      });
    }
  }
}

/** Mounts the launcher into `root`; resolves once the first list has loaded (or failed). */
export function mountLauncher(root: HTMLElement, host: Host = browserHost): Promise<void> {
  const launcher = new Launcher(root, host);
  launcher.listen();
  launcher.search.focus();
  return launcher.load().then(() => launcher.continuation());
}
