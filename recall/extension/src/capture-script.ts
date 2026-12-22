/**
 * capture.js: injected on demand by `scripting.executeScript({files: ['capture.js']})` into one document's isolated
 * world, never as a content script: the page's own document answers its text, a frame inside it only whether it shows a
 * sensitive field. executeScript answers the value of the script's last statement, which the build appends
 * (scripts/build.mjs: `recallCapture.result;`).
 */
import { readPage, sensitiveFields } from './page-text.ts';

/** The build's version, set by scripts/build.mjs. */
declare const RECALL_BUILD: string;

const inFrame = document.defaultView !== document.defaultView?.top;

export const result = inFrame ? sensitiveFields(document).found : readPage(document, RECALL_BUILD);
