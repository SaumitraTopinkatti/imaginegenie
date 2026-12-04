// SelectMenu keyboard/behavior contract: the custom dropdown opens from the
// trigger, arrows wrap, Home/End jump, typeahead finds Qwen, Enter commits,
// Esc/Tab/outside-click close without side effects (no history entry, no
// sheet close), and the same control works inside the mobile composer sheet.
import type { Page } from "@playwright/test";
import { test, expect, ensureComposerOpen, chooseOption } from "../fixtures";

function modelBox(app: Page) {
  return app.getByRole("combobox", { name: "Model", exact: true });
}

function modelMenu(app: Page) {
  return app.getByRole("listbox", { name: "Model" });
}

const histLen = (app: Page) => app.evaluate(() => window.history.length);

test("click opens: listbox, controls, activedescendant, Esc returns focus", async ({ app }) => {
  await ensureComposerOpen(app);
  const box = modelBox(app);
  await expect(box).toHaveAttribute("data-value", "seedream");
  await expect(box).toHaveAttribute("aria-expanded", "false");
  await expect(box).not.toHaveAttribute("aria-controls", /./);
  const before = await histLen(app);
  await box.click();
  await expect(box).toHaveAttribute("aria-expanded", "true");
  await expect(modelMenu(app)).toBeVisible();
  await expect(box).toBeFocused();
  const controls = await box.getAttribute("aria-controls");
  expect(controls).toBeTruthy();
  await expect(app.locator(`#${controls} [role="option"]`)).toHaveCount(7);
  await expect(box).toHaveAttribute("aria-activedescendant", new RegExp(`${controls}-opt-0$`));
  await app.keyboard.press("Escape");
  await expect(modelMenu(app)).toBeHidden();
  await expect(box).toBeFocused();
  expect(await histLen(app)).toBe(before);
});

test("Space and ArrowDown open from a closed menu", async ({ app }) => {
  await ensureComposerOpen(app);
  const box = modelBox(app);
  await box.focus();
  await app.keyboard.press("Space");
  await expect(modelMenu(app)).toBeVisible();
  await app.keyboard.press("Escape");
  await expect(modelMenu(app)).toBeHidden();
  await app.keyboard.press("ArrowDown");
  await expect(modelMenu(app)).toBeVisible();
  await expect(box).toBeFocused();
  await app.keyboard.press("Escape");
});

test("arrows wrap, Home/End jump, typeahead q, Enter commits", async ({ app }) => {
  await ensureComposerOpen(app);
  const box = modelBox(app);
  await box.click();
  // First option active: ArrowUp wraps to the last (Recraft, index 6).
  await app.keyboard.press("ArrowUp");
  let active = await box.getAttribute("aria-activedescendant");
  expect(active).toMatch(/-opt-6$/);
  await app.keyboard.press("ArrowDown");
  active = await box.getAttribute("aria-activedescendant");
  expect(active).toMatch(/-opt-0$/);
  await app.keyboard.press("End");
  expect(await box.getAttribute("aria-activedescendant")).toMatch(/-opt-6$/);
  await app.keyboard.press("Home");
  expect(await box.getAttribute("aria-activedescendant")).toMatch(/-opt-0$/);
  // Typeahead "q" lands on Qwen Image 3 Pro (index 2); Enter selects it.
  const before = await histLen(app);
  await app.keyboard.press("q");
  expect(await box.getAttribute("aria-activedescendant")).toMatch(/-opt-2$/);
  await app.keyboard.press("Enter");
  await expect(modelMenu(app)).toBeHidden();
  await expect(box).toHaveAttribute("data-value", "qwen");
  await expect(box).toBeFocused();
  expect(await histLen(app)).toBe(before);
});

test("closed-menu multi-char typeahead accumulates within 500ms", async ({ app }) => {
  await ensureComposerOpen(app);
  const box = modelBox(app);
  // Start from Qwen so multi-char matches move deterministically.
  await chooseOption(app, "Model", "Qwen Image 3 Pro");
  await expect(box).toHaveAttribute("data-value", "qwen");
  await box.focus();
  // "qw" matches nothing but must keep Qwen active: a buffer reset on open
  // would have wiped "q" and landed on Seedream 5.5 instead.
  await app.keyboard.press("q");
  await app.keyboard.press("w");
  await expect(modelMenu(app)).toBeVisible();
  expect(await box.getAttribute("aria-activedescendant")).toMatch(/-opt-2$/);
  await app.keyboard.press("Escape");
  // "se" lands on Seedream 5.0 Pro; Enter commits it.
  await box.focus();
  await app.keyboard.press("s");
  await app.keyboard.press("e");
  expect(await box.getAttribute("aria-activedescendant")).toMatch(/-opt-0$/);
  await app.keyboard.press("Enter");
  await expect(box).toHaveAttribute("data-value", "seedream");
});

test("Tab closes and moves into Prompt", async ({ app }) => {
  await ensureComposerOpen(app);
  const box = modelBox(app);
  await box.click();
  await expect(modelMenu(app)).toBeVisible();
  await app.keyboard.press("Tab");
  await expect(modelMenu(app)).toBeHidden();
  await expect(app.getByRole("textbox", { name: "Prompt", exact: true })).toBeFocused();
});

test("outside click closes without stealing focus or history", async ({ app }) => {
  await ensureComposerOpen(app);
  const box = modelBox(app);
  const before = await histLen(app);
  await box.click();
  await expect(modelMenu(app)).toBeVisible();
  if (test.info().project.name === "mobile") {
    // The sheet backdrop covers everything outside the sheet (and the open
    // menu covers Prompt inside it): tapping the backdrop strip above the
    // sheet is the outside click (raw coordinates: the sheet covers the
    // backdrop's own center). Both menu and sheet close; focus is never
    // yanked back by the menu.
    const vp = await app.evaluate(() => ({ w: window.innerWidth }));
    await app.mouse.click(vp.w / 2, 30);
    await expect(modelMenu(app)).toBeHidden();
    await expect(app.getByRole("dialog", { name: "Image composer" })).toBeHidden();
    await expect(box).not.toBeFocused();
  } else {
    const prompt = app.getByRole("textbox", { name: "Prompt", exact: true });
    await prompt.click();
    await expect(modelMenu(app)).toBeHidden();
    await expect(prompt).toBeFocused();
    await expect(box).not.toBeFocused();
  }
  expect(await histLen(app)).toBe(before);
});

test("mobile sheet: menu opens inside, Esc keeps the sheet, select works", async ({ app }) => {
  test.skip(test.info().project.name !== "mobile", "mobile sheet only");
  await ensureComposerOpen(app);
  const sheet = app.getByRole("dialog", { name: "Image composer" });
  await expect(sheet).toBeVisible();
  const box = modelBox(app);
  await box.click();
  // Popup portals into the sheet wrapper, above sheet content.
  await expect(modelMenu(app)).toBeVisible();
  expect(await modelMenu(app).evaluate((el) => !!el.closest('[aria-modal="true"]'))).toBe(true);
  const before = await histLen(app);
  await app.keyboard.press("Escape");
  await expect(modelMenu(app)).toBeHidden();
  await expect(sheet).toBeVisible();
  expect(await histLen(app)).toBe(before);
  await chooseOption(app, "Model", "Qwen Image 3 Pro");
  await expect(box).toHaveAttribute("data-value", "qwen");
  await expect(sheet).toBeVisible();
});
