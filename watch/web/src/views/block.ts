/** What only a watch of a picked block has: its picture, its own short settings, and picking the block again. */
import { create, equals } from '@ziyixi/proto/protobuf';
import type { Change } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { FailureReason, WatchSchema, type BlockSource, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { el, fill, kitButton, textField, toast } from '@ziyixi/ui-dom';
import { api, conflictWatch, errorMessage, newRequestId, withRetry } from '../api.ts';
import type { ViewContext } from '../app.ts';
import { watchIdOf } from '../format.ts';
import { conditionOf, KIND_WORDS, missing, triggerOf } from '../picker/conditions.ts';
import { conditionFields, PaceNote, routineFields } from '../picker/fields.ts';
import { kindOf } from '../picker/geometry.ts';
import { maskOf, routineInit, routineOf } from '../picker/picks.ts';
import { ignoredList, type FormOptions } from '../settings.ts';
import { wordsOf } from '../words.ts';

export const blockOf = (watch: Watch): BlockSource | null => watch.source?.block ?? null;

/** 数字，选的时候是 3,900 元. The words in a picture are not what is watched. */
export function blockText(block: BlockSource): string {
  const kind = kindOf(block);
  return block.text === '' || kind === 'picture' ? KIND_WORDS[kind] : `${KIND_WORDS[kind]}，选的时候是 ${block.text}`;
}

/** Runs `read` once `node` comes into view. */
function whenSeen(node: HTMLElement, read: () => void): void {
  const seen = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    seen.disconnect();
    read();
  });
  seen.observe(node);
}

async function imageOf(snapshot: string, alt: string): Promise<HTMLElement | null> {
  if (snapshot === '') return null;
  const image = await api.getSnapshotImage({ name: `${snapshot}/image` }).catch(() => null);
  if (image === null || !image.available || image.jpegBase64 === '') return null;
  return el('img', { src: `data:image/jpeg;base64,${image.jpegBase64}`, alt, decoding: 'async' });
}

/**
 * What the block was at the last look: a picture as it is, anything else as its words, never as a crop of the page.
 * `brief`: words read now stand without 现在是, as in a list under the watch's name.
 */
export function blockNow(watch: Watch, block: BlockSource, brief = false): HTMLElement {
  const kind = kindOf(block);
  const place = el('div', { class: 'block-now', 'data-kind': kind });
  const picture = async () => {
    const image = await imageOf(watch.latestSnapshot, `“${watch.displayName}”现在的样子`);
    fill(place, image ?? el('p', { class: 'hint' }, '还没有存下它的样子'));
  };
  const words = async () => {
    const now = await latestText(watch);
    const text = now ?? block.text;
    if (text === '') return;
    const figure = kind === 'number' || kind === 'date' ? ' block-figure' : '';
    fill(
      place,
      now !== null && brief ? null : el('p', { class: 'hint' }, now === null ? '选的时候是' : '现在是'),
      el('p', { class: `block-value${figure}` }, text),
    );
  };
  whenSeen(place, () => void (kind === 'picture' ? picture() : words()));
  return place;
}

/** A picture's change is its two pictures. */
export function changePictures(change: Change): HTMLElement {
  const place = el('div', { class: 'change-pictures' });
  const side = async (snapshot: string, label: string) => {
    const image = await imageOf(snapshot, `${label}的样子`);
    return el('figure', {}, image ?? el('p', { class: 'hint' }, '图已经清掉了'), el('figcaption', {}, label));
  };
  whenSeen(place, () => {
    void api
      .getChange({ name: change.name })
      .then(async ({ beforeSnapshot, afterSnapshot }) =>
        fill(place, ...(await Promise.all([side(beforeSnapshot, '变化前'), side(afterSnapshot, '变化后')]))),
      )
      .catch((error: unknown) => fill(place, el('p', { class: 'hint' }, errorMessage(error))));
  });
  return place;
}

/** 重新选: the main thing to do when the block is lost. */
export function pickAgain(ctx: ViewContext, watch: Watch): HTMLElement {
  const lost = watch.health?.lastFailure === FailureReason.BLOCK_LOST;
  return kitButton('重新选', () => ctx.go(`/new?watch=${watchIdOf(watch.name)}`), {
    size: 's',
    ...(lost ? { kind: 'primary' } : {}),
  });
}

/** The block's words as they were last read; null: that is not known. */
async function latestText({ latestSnapshot }: Watch): Promise<string | null> {
  if (latestSnapshot === '') return null;
  const snapshot = await api.getSnapshot({ name: latestSnapshot }).catch(() => null);
  return wordsOf(snapshot?.markdown ?? '') || null;
}

/** Whether both hold the same settings of this form. */
function sameBlock(a: Watch, b: Watch): boolean {
  const [one, other] = [a, b].map(({ displayName, trigger, checkIntervalMinutes, notifyPolicy }) =>
    create(WatchSchema, {
      displayName,
      checkIntervalMinutes,
      notifyPolicy,
      ...(trigger === undefined ? {} : { trigger }),
    }),
  );
  return one !== undefined && other !== undefined && equals(WatchSchema, one, other);
}

/** The settings of a watched block, saved with only what they changed and the etag; a conflict loads the latest. */
export function blockSettings(
  settings: HTMLElement,
  [watch, block]: readonly [Watch, BlockSource],
  { reload, onUnignore }: FormOptions & { readonly reload: (saved: boolean) => Promise<void> },
): { readonly edited: boolean; readonly take: (watch: Watch) => boolean } {
  let stored = watch;
  let edited = false;
  const kind = kindOf(block);
  let condition = conditionOf(kind, watch.trigger);
  let routine = routineOf(watch);
  const note = new PaceNote();
  note.show(routine, [kind]);
  const name = el('input', { maxlength: '80' });
  name.value = watch.displayName;
  name.addEventListener('input', () => {
    edited = true;
  });
  const ignored = el('div', {});
  const showIgnored = ({ normalize }: Watch) => {
    const rows = ignoredList(normalize?.ignoredLines ?? [], onUnignore);
    fill(ignored, ...rows);
    ignored.hidden = rows.length === 0;
  };
  showIgnored(watch);
  const store = async () => {
    const text = (await latestText(stored)) ?? block.text;
    const before = conditionOf(kind, stored.trigger);
    const stuck = name.value.trim() === '' ? '起个名字' : missing(condition, text, before);
    if (stuck !== null) {
      toast(`还差一步：${stuck}`, { tone: 'info' });
      return;
    }
    const trigger = triggerOf(condition, text, before);
    const init = {
      displayName: name.value.trim(),
      ...(trigger === undefined ? {} : { trigger }),
      ...routineInit(routine),
    };
    const next = create(WatchSchema, { name: stored.name, etag: stored.etag, ...init });
    const requestId = newRequestId();
    try {
      await withRetry(() => api.updateWatch({ watch: next, updateMask: { paths: maskOf(init) }, requestId }));
      toast('已保存');
      await reload(true);
    } catch (error) {
      toast(errorMessage(error), { tone: 'danger' });
      if (conflictWatch(error) !== null) await reload(true);
    }
  };
  const save = kitButton(
    '保存设置',
    () => {
      save.disabled = true;
      void store().finally(() => {
        save.disabled = false;
      });
    },
    { kind: 'primary' },
  );
  fill(
    settings,
    el('summary', {}, '设置'),
    el(
      'div',
      { class: 'block-settings' },
      textField(name, { label: '名字' }),
      conditionFields(condition, [kind], (next) => {
        condition = next;
        edited = true;
      }),
      routineFields(routine, (next) => {
        routine = next;
        edited = true;
        note.show(routine, [kind]);
      }),
      note.element,
      ignored,
      el('div', { class: 'actions' }, save),
    ),
  );
  return {
    get edited() {
      return edited;
    },
    take: (latest) => {
      // Settings changed elsewhere meanwhile are not taken: saving is refused then, and loads them.
      const same = sameBlock(stored, latest) && blockOf(latest)?.kind === block.kind;
      if (same) stored = latest;
      showIgnored(latest);
      return edited || same;
    },
  };
}
