/**
 * Puts the spans of related traces back into one piece of work: its steps in time order, each with the calls made
 * inside it. A step is a span that names its work (the attributes `todofy.step` and `todofy.work`) with everything under
 * it, in whichever service; a run that also did unrelated work (an Alarm that serves several mails) gives only its own
 * step.
 */
import type { Span } from './otlp.ts';

export interface Step {
  readonly root: Span;
  /** The root and what ran inside it, parents before children, each with its depth. */
  readonly spans: readonly { readonly span: Span; readonly depth: number }[];
}

function children(spans: readonly Span[]): ReadonlyMap<string, readonly Span[]> {
  return Map.groupBy(
    [...spans].sort((a, b) => a.start - b.start),
    (span) => span.parent,
  );
}

function descend(root: Span, below: ReadonlyMap<string, readonly Span[]>): Step {
  const spans: { span: Span; depth: number }[] = [];
  const seen = new Set<string>();
  const visit = (span: Span, depth: number) => {
    if (seen.has(span.id)) return;
    seen.add(span.id);
    spans.push({ span, depth });
    for (const child of below.get(span.id) ?? []) visit(child, depth + 1);
  };
  visit(root, 0);
  return { root, spans };
}

/** Keep the failed root that the request list shows when no named step in its service failed. */
export function steps(spans: readonly Span[]): Step[] {
  const found: Step[] = [];
  for (const trace of Map.groupBy(spans, (span) => span.trace).values()) {
    const ids = new Map(trace.map((span) => [span.id, span]));
    const failedServices = new Set(trace.filter((s) => s.failed && s.step !== '').map((s) => s.service));
    const visible = (s: Span) => s.step !== '' || (s.parent === '' && s.failed && !failedServices.has(s.service));
    // Bounded by the trace's own size: IDs come from outside, so a span could name itself as its ancestor.
    const inside = (span: Span): boolean => {
      let parent = ids.get(span.parent);
      for (let left = trace.length; parent !== undefined && left > 0; left -= 1) {
        if (visible(parent)) return true;
        parent = ids.get(parent.parent);
      }
      return false;
    };
    const marked = trace.filter((span) => visible(span) && !inside(span));
    const roots = marked.length > 0 ? marked : trace.filter((span) => !ids.has(span.parent));
    const below = children(trace);
    found.push(...roots.map((root) => descend(root, below)));
  }
  return found.sort((a, b) => a.root.start - b.root.start);
}
