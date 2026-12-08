import { afterEach, expect, it, vi } from "vitest";
import { rememberUpcomingLayout, upcomingLayout } from "./upcoming-layout";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("starts on the board in a wide window and on the list in a narrow one", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(min-width: 1200px)",
  }));
  expect(upcomingLayout()).toBe("board");
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  expect(upcomingLayout()).toBe("list");
});

it("keeps the owner's choice over the window's width", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  rememberUpcomingLayout("list");
  expect(upcomingLayout()).toBe("list");
  rememberUpcomingLayout("board");
  expect(upcomingLayout()).toBe("board");
  localStorage.setItem("tasks.upcoming-layout", "grid");
  expect(upcomingLayout()).toBe("board");
});
