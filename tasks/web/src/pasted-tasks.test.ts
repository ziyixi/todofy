import { expect, it } from "vitest";
import { pastedTitles } from "./pasted-tasks";

it("splits a pasted list into titles without markers or blank lines", () => {
  expect(
    pastedTitles(
      "- Synthetic one\r\n\n* Synthetic two\n• Synthetic three\n1. Synthetic four\n2) Synthetic five\n- [ ] Synthetic six\n[x] Synthetic seven\n   \n",
    ),
  ).toEqual([
    "Synthetic one",
    "Synthetic two",
    "Synthetic three",
    "Synthetic four",
    "Synthetic five",
    "Synthetic six",
    "Synthetic seven",
  ]);
});

it("keeps a single line as one title and caps each title at 500 characters", () => {
  expect(pastedTitles("Synthetic single line")).toEqual([
    "Synthetic single line",
  ]);
  expect(pastedTitles(`${"a".repeat(600)}\nb`)[0]).toHaveLength(500);
  // A number that is part of the title stays.
  expect(pastedTitles("2026 plan\n3 books")).toEqual(["2026 plan", "3 books"]);
});
