import { afterEach, expect, it } from "vitest";
import { rememberExpanded, wasExpanded } from "./expanded-tasks";

afterEach(() => localStorage.clear());

it("remembers opened branches, forgets closed ones and keeps only the newest hundred", () => {
  rememberExpanded("synthetic-a", true);
  rememberExpanded("synthetic-b", true);
  expect(wasExpanded("synthetic-a")).toBe(true);
  rememberExpanded("synthetic-a", false);
  expect(wasExpanded("synthetic-a")).toBe(false);
  expect(wasExpanded("synthetic-b")).toBe(true);
  for (let index = 0; index < 100; index++)
    rememberExpanded(`synthetic-${index}`, true);
  expect(wasExpanded("synthetic-b")).toBe(false);
  expect(wasExpanded("synthetic-99")).toBe(true);
});

it("reads a damaged entry as nothing remembered", () => {
  localStorage.setItem("tasks.expanded-tasks", "{not json");
  expect(wasExpanded("synthetic-a")).toBe(false);
  rememberExpanded("synthetic-a", true);
  expect(wasExpanded("synthetic-a")).toBe(true);
});
