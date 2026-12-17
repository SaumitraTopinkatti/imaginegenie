import type { Page } from "@playwright/test";
import { test, expect, chooseOption, seedLibrary } from "../fixtures";
import { pngDataUrl } from "../mock-api/png.mjs";

// The e2e secure store encodes payloads for inspection. Wait for the actual
// IndexedDB writes before refreshing, including on slower machines.
async function cacheValues(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("imaginegenie-ui-cache", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const rows = await new Promise<Array<{ id: string; payload: { iv: string; data: string } }>>((resolve, reject) => {
        const req = db.transaction("drafts").objectStore("drafts").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return Object.fromEntries(rows.filter((r) => r.payload.iv === "mock").map((r) => [
        r.id.slice(r.id.indexOf(":") + 1), JSON.parse(atob(r.payload.data)) as unknown,
      ]));
    } finally {
      db.close();
    }
  });
}

test("Studio restores draft, model settings, references and filters on refresh", async ({ app }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop controls are visible without a sheet");
  await chooseOption(app, "Model", "Muse Image 2");
  await app.getByRole("button", { name: "Aspect ratio 16:9" }).click();
  await app.getByRole("button", { name: "More images" }).click();
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill("An unfinished mountain scene");
  const prompt = app.getByRole("textbox", { name: "Prompt", exact: true });
  await prompt.press("Control+Home");
  for (let i = 0; i < 3; i++) await prompt.press("ArrowRight");
  for (let i = 0; i < 10; i++) await prompt.press("Shift+ArrowRight");
  await app.getByRole("textbox", { name: "Search prompts" }).fill("mountain");
  await chooseOption(app, "Filter by shape", "16:9");
  const image = pngDataUrl(64, 64, "solid");
  await app.locator('input[type="file"][accept="image/png,image/jpeg,image/webp"]').setInputFiles({
    name: "reference.png", mimeType: "image/png", buffer: Buffer.from(image.split(",")[1], "base64"),
  });
  await expect(app.getByAltText("Reference 1")).toBeVisible();
  await expect.poll(async () => {
    const v = await cacheValues(app);
    return [v["studio.model"], v["studio.aspect"], v["studio.count"], v["studio.prompt"],
      v["studio.search"], v["studio.filter"], Array.isArray(v["studio.refs"]) ? v["studio.refs"].length : 0,
      v["studio.promptSelection"]];
  }).toEqual(["muse", "16:9", "2", "An unfinished mountain scene", "mountain", "16:9", 1, { start: 3, end: 13 }]);
  await app.reload();
  await expect(app.getByRole("combobox", { name: "Model", exact: true })).toHaveAttribute("data-value", "muse");
  await expect(app.getByRole("button", { name: "Aspect ratio 16:9" })).toHaveAttribute("aria-pressed", "true");
  await expect(app.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("An unfinished mountain scene");
  await expect.poll(() => app.getByRole("textbox", { name: "Prompt", exact: true }).evaluate(
    (el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]
  )).toEqual([3, 13]);
  await expect(app.getByRole("textbox", { name: "Search prompts" })).toHaveValue("mountain");
  await expect(app.getByRole("combobox", { name: "Filter by shape" })).toHaveAttribute("data-value", "16:9");
  await expect(app.getByAltText("Reference 1")).toBeVisible();
  await expect(app.locator(".stepper .val")).toHaveText("2");
  await expect(app.getByRole("button", { name: "Remove reference 1" })).toBeEnabled();
});

test("Studio restores gallery scroll after library loads", async ({ app }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop gallery scrolls internally");
  await app.setViewportSize({ width: 1280, height: 900 });
  await seedLibrary(app, { records: Array.from({ length: 18 }, (_, i) => ({ prompt: `Gallery item ${i}` })) });
  await app.reload();
  const gallery = app.locator("#gallery");
  await expect(gallery.locator(".card")).toHaveCount(18);
  await gallery.evaluate((el) => { el.scrollTop = 500; });
  await expect.poll(async () => (await cacheValues(app))["studio.gallery"]).toBe(500);
  await app.reload();
  await expect(gallery.locator(".card")).toHaveCount(18);
  await expect.poll(() => gallery.evaluate((el) => el.scrollTop)).toBe(500);
});

test("obsolete model and invalid settings fall back safely", async ({ app }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Desktop controls are visible without a sheet");
  await expect.poll(async () => {
    const v = await cacheValues(app);
    return ["studio.model", "studio.aspect", "studio.quality", "studio.resolution", "studio.prompt"].every((k) => k in v);
  }).toBe(true);
  await app.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("imaginegenie-ui-cache", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("drafts", "readwrite");
      const store = tx.objectStore("drafts");
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const row = cursor.value as { id: string; version: number; payload: { data: string } };
        if (["studio.model", "studio.aspect", "studio.quality", "studio.resolution"].some((key) => row.id.endsWith(`:${key}`))) {
          row.payload.data = btoa(JSON.stringify("obsolete-value"));
          cursor.update(row);
        }
        if (row.id.endsWith(":studio.prompt")) {
          row.version = 999;
          row.payload.data = btoa(JSON.stringify("obsolete draft"));
          cursor.update(row);
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await app.reload();
  await expect(app.getByRole("combobox", { name: "Model", exact: true })).toHaveAttribute("data-value", "seedream");
  await expect(app.getByRole("button", { name: "Aspect ratio auto" })).toHaveAttribute("aria-pressed", "true");
  await expect(app.getByRole("button", { name: /^1K/ })).toHaveAttribute("aria-pressed", "true");
  await expect(app.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("");
});
