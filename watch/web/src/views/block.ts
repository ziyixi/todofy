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

export const blockOf = (watch: Watch): BlockSource | null => watch.source?.block ?? null;

/** 数字，选的时候是 3,900 元. */
export function blockText(block: BlockSource): string {
  const kind = KIND_WORDS[kindOf(block)];
  return block.text === '' ? kind : `${kind}，选的时候是 ${block.text}`;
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

/** The block as the browser last saw it; nothing where no picture is kept. */
export function blockPicture(watch: Watch): HTMLElement {
  const place = el('div', { class: 'block-picture' });
  whenSeen(place, () => {
    void imageOf(watch.latestSnapshot, `“${watch.displayName}”现在的样子`).then((image) => fill(place, image));
  });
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

/** The block's text as it was last read, or as it was picked. */
async function readText(watch: Watch, block: BlockSource): Promise<string> {
  if (watch.latestSnapshot === '') return block.text;
  const snapshot = await api.getSnapshot({ name: watch.latestSnapshot }).catch(() => null);
  return snapshot === null || snapshot.markdown === '' ? block.text : snapshot.markdown;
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
  reload: (saved: boolean) => Promise<void>,
): { readonly take: (watch: Watch) => boolean } {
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
  const store = async () => {
    const text = await readText(stored, block);
    const stuck = name.value.trim() === '' ? '起个名字' : missing(condition, text);
    if (stuck !== null) {
      toast(`还差一步：${stuck}`, { tone: 'info' });
      return;
    }
    const trigger = triggerOf(condition, text);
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
      el('div', { class: 'actions' }, save),
    ),
  );
  return {
    take: (latest) => {
      // Settings changed elsewhere meanwhile are not taken: saving is refused then, and loads them.
      if (edited && sameBlock(stored, latest)) stored = latest;
      return edited;
    },
  };
}
