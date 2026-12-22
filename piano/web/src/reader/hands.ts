/**
 * Fingers, the pencil, a pedal and the keyboard. A tap on the right half turns on, on the left edge back, in the middle
 * calls the buttons; the pencil writes at once, without a mode; a pedal is a keyboard with the arrow or page keys.
 */
import { pressSpent } from './bars.ts';

export interface Hands {
  readonly turn: (by: 1 | -1) => void;
  readonly middle: () => void;
  /** A finger that rests on the score. */
  readonly hold: (x: number, y: number) => void;
  /** Choosing a passage: a finger on a bar, and where it moved to. While it answers true nothing else happens. */
  readonly choose: (x: number, y: number, phase: 'down' | 'move' | 'up') => boolean;
  /** `cancel` ends a line that the system took from the pencil: its event is the last one that was given before. */
  readonly pen: (event: PointerEvent, phase: 'down' | 'move' | 'up' | 'cancel') => void;
  /** Two fingers moved apart or together. */
  readonly size: (by: 1 | -1) => void;
}

const HOLD = 480;
/** So long after the pencil a touch is the hand that holds it, in milliseconds. */
const PALM = 700;
const MOVED = 12;
const SWIPE = 48;
/** So near the edge of the screen Safari takes a swipe for a way back out of the piece. */
const EDGE = 24;
const NEXT = new Set(['ArrowRight', 'ArrowDown', 'PageDown', ' ', 'Enter']);
const BACK = new Set(['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace']);

interface Press {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly choosing: boolean;
  held: boolean;
  timer: number;
}

/** Two fingers that move apart or together; `free` says whether they are fingers, and not the hand beside the pencil. */
function pinches(root: HTMLElement, size: Hands['size'], free: () => boolean): void {
  let apart: number | null = null;
  const move = (event: TouchEvent): void => {
    event.preventDefault();
    const [a, b] = event.touches;
    if (a === undefined || b === undefined) return;
    if (!free()) {
      apart = null;
      return;
    }
    const now = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    apart ??= now;
    if (now > apart * 1.3 && now > 40) {
      size(1);
      apart = now;
    } else if (now < apart * 0.72) {
      size(-1);
      apart = now;
    }
  };
  root.addEventListener('touchmove', move, { passive: false });
  // Not when a finger leaves: the row it stood on may be gone by then, and its end is told to nobody.
  root.addEventListener('touchstart', () => (apart = null), { passive: true });
}

export function listen(root: HTMLElement, hands: Hands): () => void {
  let press: Press | null = null;
  /** The last event of the line the pencil is writing. */
  let line: PointerEvent | null = null;
  let penAt = -Infinity;
  const drop = (): void => {
    if (press !== null) window.clearTimeout(press.timer);
    press = null;
  };
  const down = (event: PointerEvent): void => {
    if (pressSpent()) return;
    if (event.pointerType === 'pen') {
      drop();
      event.preventDefault();
      root.setPointerCapture(event.pointerId);
      [line, penAt] = [event, performance.now()];
      hands.pen(event, 'down');
      return;
    }
    // A hand resting beside the pencil is not a finger that turns the page.
    if (performance.now() - penAt < PALM || press !== null || !event.isPrimary) return;
    const { clientX: x, clientY: y, pointerId: id } = event;
    const next: Press = { id, x, y, choosing: hands.choose(x, y, 'down'), held: false, timer: 0 };
    next.timer = window.setTimeout(() => {
      if (next.choosing) return;
      next.held = true;
      hands.hold(x, y);
    }, HOLD);
    press = next;
  };
  const move = (event: PointerEvent): void => {
    if (event.pointerType === 'pen') {
      penAt = performance.now();
      if (line === null || event.buttons === 0) return;
      line = event;
      hands.pen(event, 'move');
      return;
    }
    if (press?.id !== event.pointerId) return;
    if (press.choosing) hands.choose(event.clientX, event.clientY, 'move');
    else if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > MOVED) window.clearTimeout(press.timer);
  };
  const up = (event: PointerEvent): void => {
    if (event.pointerType === 'pen') {
      penAt = performance.now();
      if (line !== null) hands.pen(event, 'up');
      line = null;
      return;
    }
    if (press?.id !== event.pointerId) return;
    const { x, y, held, choosing } = press;
    drop();
    if (choosing) {
      hands.choose(event.clientX, event.clientY, 'up');
      return;
    }
    if (held) return;
    const dx = event.clientX - x;
    const dy = event.clientY - y;
    if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy) * 1.4) hands.turn(dx < 0 ? 1 : -1);
    else if (Math.hypot(dx, dy) <= MOVED) {
      const { left, width } = root.getBoundingClientRect();
      const at = (event.clientX - left) / width;
      if (at > 0.55) hands.turn(1);
      else if (at < 0.22) hands.turn(-1);
      else hands.middle();
    }
  };
  /** The system takes a touch away, for a gesture of its own or a call: a finger has done nothing, a line is kept. */
  const cancel = ({ pointerType }: PointerEvent): void => {
    drop();
    if (pointerType !== 'pen' || line === null) return;
    hands.pen(line, 'cancel');
    line = null;
  };
  const key = (event: KeyboardEvent): void => {
    if (event.target instanceof Element && event.target.closest('input, textarea, .pc-pop, dialog') !== null) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // Only a button that the Tab key went to has the focus (Reader gives it back after a click).
    if ((event.key === ' ' || event.key === 'Enter') && event.target instanceof HTMLButtonElement) return;
    // A pedal held down says its key again and again.
    if (NEXT.has(event.key) || BACK.has(event.key)) {
      event.preventDefault();
      if (!event.repeat) hands.turn(NEXT.has(event.key) ? 1 : -1);
    }
  };
  const still = (event: Event): void => event.preventDefault();
  const edge = (event: TouchEvent): void => {
    const x = event.touches[0]?.clientX ?? EDGE;
    if (x < EDGE || x > window.innerWidth - EDGE) event.preventDefault();
  };
  root.addEventListener('pointerdown', down);
  root.addEventListener('pointermove', move);
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', cancel);
  // Safari would scroll, zoom or select under a finger that means the score.
  pinches(root, hands.size, () => {
    if (performance.now() - penAt < PALM) return false;
    drop();
    return true;
  });
  root.addEventListener('touchstart', edge, { passive: false });
  root.addEventListener('dblclick', still);
  root.addEventListener('contextmenu', still);
  window.addEventListener('keydown', key);
  return () => {
    drop();
    window.removeEventListener('keydown', key);
  };
}
