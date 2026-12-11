/** The most tasks one paste creates; a longer paste is refused rather than cut. */
export const PASTE_MAX = 50;
// A list marker that a copied list carries: "- ", "* ", "• ", "1. ", "2) " or a checkbox "[ ] " / "[x] ".
const MARKER = /^(?:[-*•]\s+|\d{1,3}[.)]\s+)?(?:\[[ xX]\]\s+)?/;

// feature: task.paste-lines
/**
 * The task titles of a pasted text: one per non-empty line, without list markers, at most 500 characters each.
 * Fewer than two lines is an ordinary paste.
 */
export function pastedTitles(text: string): string[] {
  return text
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim().replace(MARKER, '').trim().slice(0, 500))
    .filter(Boolean);
}
