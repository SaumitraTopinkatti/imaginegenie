import { test, expect, seedLibrary, gotoTab, chooseOption } from "../fixtures";

test("reference filters and unsaved edits survive refresh", async ({ app }) => {
  await seedLibrary(app, { references: [
    { name: "Amber", group: "Portraits" },
    { name: "Blue", group: "Scenes" },
  ] });
  await gotoTab(app, "refs");
  await chooseOption(app, "Filter by group", "Portraits");
  await chooseOption(app, "Sort references", "Name Z–A");
  await app.getByRole("textbox", { name: "Search references" }).fill("Amber");
  await app.getByRole("button", { name: "Edit Amber" }).click();
  await app.getByRole("textbox", { name: "Reference name" }).fill("Amber draft");
  await app.getByRole("textbox", { name: "Reference description" }).fill("Unfinished description");
  await app.reload();
  await expect(app.getByRole("textbox", { name: "Search references" })).toHaveValue("Amber");
  await expect(app.getByRole("combobox", { name: "Filter by group" })).toContainText("Portraits");
  await expect(app.getByRole("combobox", { name: "Sort references" })).toContainText("Name Z–A");
  await expect(app.getByRole("textbox", { name: "Reference name" })).toHaveValue("Amber draft");
  await expect(app.getByRole("textbox", { name: "Reference description" })).toHaveValue("Unfinished description");
  await app.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(app.getByRole("button", { name: "Edit Amber" })).toBeVisible();
});
