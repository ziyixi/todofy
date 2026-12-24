import { LOSS } from '../lib/labels';
import type { Reg } from '../lib/registry';
import { lossOf } from '../lib/signals';
import { Pill } from './ui';

/** What an error costs the owner, from its card, in two or three words. */
export function LossPill({ reg, source, code }: { reg: Reg; source: string; code: string }) {
  const { label, tone } = LOSS[lossOf(reg, source, code)];
  return <Pill tone={tone}>{label}</Pill>;
}
