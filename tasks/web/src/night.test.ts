import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { contrast, parseTokens, resolveToken } from "@ziyixi/ui-tokens";
import { describe, expect, it } from "vitest";

// Todoist's colours (--tasks-* in styles.css) in the shared night scheme, measured as WCAG 2.1 contrast on the grounds
// they sit on: marks (flags, date icons, priority circles) 3:1, words (dates, the finish button) 4.5:1. By day they
// are Todoist's own, kept as they are.
const NIGHT = ":root[data-color-scheme='auto']";
const css = readFileSync(join(import.meta.dirname, "styles.css"), "utf8");
const shared = readFileSync(
  createRequire(import.meta.url).resolve("@ziyixi/ui-tokens/tokens.css"),
  "utf8",
);
const own = { ...parseTokens(css), ...parseTokens(css, NIGHT) };
const pc = { ...parseTokens(shared), ...parseTokens(shared, NIGHT) };
const value = (name: string) => resolveToken(name, own, pc);
const ratio = (front: string, ground: string) =>
  contrast(value(front), value(ground));

const MARKS = [
  "tasks-red",
  "tasks-orange",
  "tasks-blue",
  "tasks-grey",
  "tasks-green",
  "tasks-amber",
  "tasks-violet",
  "tasks-purple",
  "tasks-p1",
  "tasks-p2",
  "tasks-p3",
  "tasks-p4",
];
const WORDS = [
  "tasks-red",
  "tasks-green",
  "tasks-amber",
  "tasks-purple",
  "tasks-overdue",
  "tasks-deadline",
  "tasks-finish-p1",
  "tasks-finish-p2",
  "tasks-finish-p3",
];

describe("Tasks' colours at night", () => {
  it("lift every Todoist colour the page draws", () => {
    for (const name of [...MARKS, ...WORDS, "tasks-swipe-done"]) {
      expect(parseTokens(css, NIGHT)[name], `--${name}`).toBeDefined();
    }
  });

  it("give every mark 3:1 on the page, the sidebar and a quiet panel", () => {
    for (const mark of MARKS) {
      for (const ground of ["pc-surface", "pc-bg", "pc-surface-2"]) {
        expect(ratio(mark, ground), `--${mark} on --${ground}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("give every word 4.5:1 on the page and the sidebar", () => {
    for (const word of WORDS) {
      for (const ground of ["pc-surface", "pc-bg"]) {
        expect(ratio(word, ground), `--${word} on --${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keep the swipe hint's word readable on its ready colour", () => {
    expect(ratio("pc-surface", "tasks-swipe-done")).toBeGreaterThanOrEqual(4.5);
  });

  it("hand planning-ui the lifted priorities and overdue colour", () => {
    for (const n of [1, 2, 3, 4]) {
      expect(value(`product-library-priorities-p${n}-primary-idle-tint`)).toBe(
        value(`tasks-p${n}`),
      );
    }
    expect(value("product-library-schedule-overdue-tint")).toBe(
      value("tasks-overdue"),
    );
  });
});
