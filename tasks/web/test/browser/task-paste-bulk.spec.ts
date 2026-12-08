import { beginTaskDrag } from "./drag";
import { expect, test, type Page } from "@playwright/test";
import { createResource, type SeededResource } from "./seed";

test.use({ serviceWorkers: "block", timezoneId: "UTC" });

async function pasteInto(page: Page, text: string) {
  await page
    .getByRole("textbox", { name: "Task name", exact: true })
    .evaluate((field, value) => {
      const data = new DataTransfer();
      data.setData("text/plain", value);
      field.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, text);
}

test("pasting several lines into a new task's name adds one task per line, and Undo removes them", async ({
  page,
  request,
}) => {
  const run = crypto.randomUUID().slice(0, 8);
  const project = await createResource(request, "projects", {
    title: `Synthetic paste ${run}`,
  });
  await page.goto(`/#/project/${project.id}`);
  await expect(
    page.getByRole("heading", { name: project.title, exact: true }),
  ).toBeVisible();
  const row = (title: string) =>
    page
      .locator(".task-row")
      .filter({ has: page.getByText(title, { exact: true }) });

  await page.keyboard.press("q");
  const dialog = page.getByRole("dialog", { name: "Add task" });
  const name = dialog.getByRole("textbox", { name: "Task name", exact: true });
  await name.fill("Synthetic kept title");
  // Two lines only offer the choice; Paste as one keeps them in this title.
  await pasteInto(page, "first part\nsecond part");
  await dialog
    .getByRole("button", { name: "Paste as one", exact: true })
    .click();
  await expect(name).toHaveValue("Synthetic kept title first part second part");

  await name.fill("");
  await pasteInto(
    page,
    `- [ ] Synthetic pasted ${run} one\n\n2. Synthetic pasted ${run} two\n* Synthetic pasted ${run} three\n`,
  );
  await dialog
    .getByRole("button", { name: "Add 3 tasks", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  for (const word of ["one", "two", "three"])
    await expect(row(`Synthetic pasted ${run} ${word}`)).toBeVisible();
  const found = await (
    await request.get(
      `/api/tasks/v1/tasks?view=search&query=${encodeURIComponent(`Synthetic pasted ${run}`)}`,
    )
  ).json();
  expect(
    found.tasks
      .filter((task: { project_id?: string }) => task.project_id === project.id)
      .map((task: { title: string }) => task.title)
      .toSorted(),
  ).toEqual(
    ["one", "three", "two"].map((word) => `Synthetic pasted ${run} ${word}`),
  );

  const notice = page.locator(".notice");
  await expect(notice).toContainText("3 tasks added");
  await notice.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(notice).toContainText("Undone");
  await expect(row(`Synthetic pasted ${run} one`)).toHaveCount(0);
  await expect(row(`Synthetic pasted ${run} three`)).toHaveCount(0);
});

test("bulk Deadline and Duplicate, and dragging a selection onto a sidebar project moves all of it", async ({
  page,
  request,
}) => {
  const run = crypto.randomUUID().slice(0, 8);
  const source = await createResource(request, "projects", {
    title: `Synthetic bulk source ${run}`,
  });
  const destination = await createResource(request, "projects", {
    title: `Synthetic bulk target ${run}`,
  });
  const tasks: SeededResource[] = [];
  for (const index of [1, 2, 3])
    tasks.push(
      await createResource(request, "tasks", {
        title: `Synthetic bulk ${run} ${index}`,
        project_id: source.id,
        sort_order: index,
      }),
    );
  const read = async (id: string) =>
    (await request.get(`/api/tasks/v1/tasks/${id}`)).json();
  await page.clock.setFixedTime(new Date("2046-03-05T18:00:00Z"));
  await page.goto(`/#/project/${source.id}`);
  const title = (index: number) =>
    page.getByText(`Synthetic bulk ${run} ${index}`, { exact: true });
  await expect(title(3)).toBeVisible();
  const bar = page.getByRole("toolbar", { name: "Selected tasks" });
  await page.getByRole("button", { name: "Select tasks", exact: true }).click();
  await title(1).click();
  await title(2).click();
  await expect(bar.getByText("2 selected", { exact: true })).toBeVisible();

  await bar.getByRole("button", { name: "Deadline", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Deadline picker" });
  await picker.getByRole("button", { name: /^Tomorrow/u }).click();
  await expect(picker).toHaveCount(0);
  await expect
    .poll(async () => (await read(tasks[1]!.id)).deadline)
    .toBe("2046-03-06");
  expect((await read(tasks[0]!.id)).deadline).toBe("2046-03-06");
  expect((await read(tasks[2]!.id)).deadline ?? "").toBe("");
  // A deadline keeps the selection for the next action.
  await expect(bar.getByText("2 selected", { exact: true })).toBeVisible();

  await bar.getByRole("button", { name: "Duplicate", exact: true }).click();
  await expect(page.locator(".notice")).toContainText(
    "Selected tasks duplicated",
  );
  await expect(title(1)).toHaveCount(2);
  await expect(title(2)).toHaveCount(2);
  await expect(title(3)).toHaveCount(1);

  // Duplicating ends the selection. Select task 3 and one task 2, then drag 3: both go to the sidebar project.
  await title(3).click();
  await title(2).first().click();
  await expect(bar.getByText("2 selected", { exact: true })).toBeVisible();
  const link = page
    .locator(".sidebar")
    .getByRole("link", { name: destination.title })
    .first();
  // Earlier tests leave many projects; the sidebar holds still during a drag, so bring the link into view first.
  await link.scrollIntoViewIfNeeded();
  await beginTaskDrag(page, title(3));
  await expect(page.locator(".task-drag-preview")).toContainText("2 tasks");
  const box = await link.boundingBox();
  if (!box) throw new Error("Sidebar project is not visible");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
    steps: 8,
  });
  await expect(link).toHaveAttribute("data-task-drop", "true");
  await page.mouse.up();
  await expect(page.locator(".notice")).toContainText("Selected tasks moved");
  await expect(title(3)).toHaveCount(0);
  await expect(title(2)).toHaveCount(1);
  expect((await read(tasks[2]!.id)).project_id).toBe(destination.id);
});
