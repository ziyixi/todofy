/**
 * A page's text as a name: its letters and digits, and the sign inside a number (1.7, 3,900, 9:30). The web UI cuts
 * names by it too.
 */
export const plainWords = (text: string): string =>
  text.replace(/(?!(?<=\p{N})[.,:]\p{N})[^\p{L}\p{N}]+/gu, ' ').trim();
