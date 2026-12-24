/**
 * Puts the spans of related traces back into one piece of work: its steps in time order, each with the calls made
 * inside it. A step is a request of the list (rows.ts) with everything under it, in whichever service. Traces are joined
 * as a whole: one run that serves two pieces of work (an Alarm with several mails) shows both as one.
 */
import type { Span } from './otlp.ts';
import { requestSpans } from './rows.ts';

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

export function steps(spans: readonly Span[]): Step[] {
  const found: Step[] = [];
  for (const trace of Map.groupBy(spans, (span) => span.trace).values()) {
    const ids = new Map(trace.map((span) => [span.id, span]));
    const listed = new Set(requestSpans(trace));
    // Bounded by the trace's own size: IDs come from outside, so a span could name itself as its ancestor.
    const inside = (span: Span): boolean => {
      let parent = ids.get(span.parent);
      for (let left = trace.length; parent !== undefined && left > 0; left -= 1) {
        if (listed.has(parent)) return true;
        parent = ids.get(parent.parent);
      }
      return false;
    };
    // A trace that names no step is drawn with all there is of it, also what was called by a span that never came.
    const named = trace.some((span) => span.step !== '');
    const roots = trace.filter((span) => (named ? listed.has(span) && !inside(span) : !ids.has(span.parent)));
    const below = children(trace);
    found.push(...roots.map((root) => descend(root, below)));
  }
  return found.sort((a, b) => a.root.start - b.root.start);
}
