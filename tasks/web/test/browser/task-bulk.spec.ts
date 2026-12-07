import { expect, test } from "@playwright/test";
import { createResource, type SeededResource } from "./seed";

test.use({ serviceWorkers: "block", timezoneId: "UTC" });

test("Select mode, Shift-click ranges and Select all drive bulk priority, label, date, move and delete", async ({
  page,
  request,
}) => {
  const project = await createResource(request, "projects", {
    title: "Synthetic bulk source",
    color: "#158fad",
  });
  const destination = await createResource(request, "projects", {
    title: "Synthetic bulk destination",
    color: "#a146ba",
  });
  const label = await createResource(request, "labels", {
    title: "synthetic-bulk-label",
    color: "#246fe0",
  });
  const tasks: SeededResource[] = [];
  for (const index of [1, 2, 3, 4])
    tasks.push(
      await createResource(request, "tasks", {
        title: `Synthetic bulk task ${index}`,
        project_id: project.id,
        sort_order: index,
      }),
    );
  const read = async (id: string) =>
    (await request.get(`/api/tasks/v1/tasks/${id}`)).json();
  await page.clock.setFixedTime(new Date("2046-03-05T18:00:00Z"));
  await page.goto(`/#/project/${project.id}`);
  const title = (index: number) =>
    page.getByText(`Synthetic bulk task ${index}`, { exact: true });
  await expect(title(4)).toBeVisible();
  const bar = page.getByRole("toolbar", { name: "Selected tasks" });
  await expect(bar).toHaveCount(0);

  await page.getByRole("button", { name: "Select tasks", exact: true }).click();
  await expect(bar).toBeVisible();
  await expect(bar.getByText("Select tasks", { exact: true })).toBeVisible();
  await expect(page.locator(".task-row .complete-button")).toHaveCount(0);
  await expect(
    bar.getByRole("button", { name: "Complete", exact: true }),
  ).toBeDisabled();
  // A click selects in select mode; Shift-click adds the rows in between.
  await title(1).click();
  await title(3).click({ modifiers: ["Shift"] });
  await expect(bar.getByText("3 selected", { exact: true })).toBeVisible();
  for (const index of [1, 2, 3])
    await expect(
      page.getByRole("checkbox", {
        name: `Select Synthetic bulk task ${index}`,
        exact: true,
      }),
    ).toBeChecked();
  await expect(
    page.getByRole("checkbox", {
      name: "Select Synthetic bulk task 4",
      exact: true,
    }),
  ).not.toBeChecked();

  await bar
    .getByRole("combobox", { name: "Set priority of selected tasks" })
    .selectOption("1");
  await expect.poll(async () => (await read(tasks[2]!.id)).priority).toBe(1);
  expect((await read(tasks[3]!.id)).priority).toBe(4);
  await expect(bar.getByText("3 selected", { exact: true })).toBeVisible();
  await bar
    .getByRole("combobox", { name: "Add a label to selected tasks" })
    .selectOption(label.id);
  await expect
    .poll(async () => (await read(tasks[0]!.id)).label_ids)
    .toEqual([label.id]);

  await bar.getByRole("button", { name: "Date", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Date picker", exact: true });
  await picker.getByRole("button", { name: /^Tomorrow/u }).click();
  await expect(picker).toHaveCount(0);
  await expect(bar.getByText("Select tasks", { exact: true })).toBeVisible();
  for (const task of tasks.slice(0, 3))
    expect((await read(task.id)).due_date).toBe("2046-03-06");
  expect((await read(tasks[3]!.id)).due_date ?? "").toBe("");

  await bar.getByRole("button", { name: "Select all", exact: true }).click();
  await expect(bar.getByText("4 selected", { exact: true })).toBeVisible();
  await page
    .getByRole("checkbox", {
      name: "Select Synthetic bulk task 4",
      exact: true,
    })
    .click();
  await bar
    .getByRole("combobox", { name: "Move selected tasks" })
    .selectOption(destination.id);
  await expect(title(1)).toHaveCount(0);
  for (const task of tasks.slice(0, 3))
    expect((await read(task.id)).project_id).toBe(destination.id);

  await title(4).click();
  await bar.getByRole("button", { name: "Delete", exact: true }).click();
  const confirm = page.getByRole("dialog", {
    name: "Delete tasks",
    exact: true,
  });
  await expect(confirm).toContainText("Delete 1 selected task");
  await confirm
    .getByRole("button", { name: "Delete task", exact: true })
    .click();
  await expect(title(4)).toHaveCount(0);
  expect(
    (await request.get(`/api/tasks/v1/tasks/${tasks[3]!.id}`)).status(),
  ).toBe(404);

  // Escape leaves select mode; a plain click opens task details again.
  await page.keyboard.press("Escape");
  await expect(bar).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Select tasks", exact: true }),
  ).toHaveAttribute("aria-pressed", "false");
});
