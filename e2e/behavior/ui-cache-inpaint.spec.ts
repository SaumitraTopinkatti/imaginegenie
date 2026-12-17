import { test, expect, seedLibrary, gotoTab, pickFirstGeneration, paintStroke, ensureInpaintControlsOpen } from "../fixtures";
import { pngDataUrl } from "../mock-api/png.mjs";
import type { Page } from "@playwright/test";

// Wait for the asynchronous encrypted write before reloading. The e2e store
// uses base64 for its test-only encryption implementation.
async function maskHistory(page: Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("imaginegenie-ui-cache");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const rows = await new Promise<Array<{ id: string; payload: { data: string } }>>((resolve, reject) => {
        const req = db.transaction("drafts").objectStore("drafts").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const row = rows.find((r) => r.id.endsWith(":inpaint.mask"));
      if (!row) return null;
      const bytes = Uint8Array.from(atob(row.payload.data), (c) => c.charCodeAt(0));
      return JSON.parse(new TextDecoder().decode(bytes)) as { strokes: Array<{ mode: string }>; redo: unknown[] };
    } finally {
      db.close();
    }
  });
}

test("inpaint draft restores source, settings, redaction and redo after refresh", async ({ app }) => {
  await seedLibrary(app, { records: [{ prompt: "Source", imageUrl: pngDataUrl(192, 128, "solid") }] });
  await app.reload();
  await gotoTab(app, "inpaint");
  await pickFirstGeneration(app);
  await paintStroke(app, { x: 0.2, y: 0.3 }, { x: 0.7, y: 0.3 });
  await app.getByRole("button", { name: "Redact", exact: true }).click();
  await paintStroke(app, { x: 0.2, y: 0.7 }, { x: 0.7, y: 0.7 });
  await app.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(async () => (await maskHistory(app))?.redo.length).toBe(1);
  await ensureInpaintControlsOpen(app);
  await app.getByRole("textbox", { name: "Inpaint instruction" }).fill("Keep this draft");
  await app.getByRole("button", { name: /^2K/ }).click();
  await app.reload();
  await expect(app.locator(".mask-overlay")).toBeVisible();
  await expect(app.getByRole("button", { name: "Redact", exact: true })).toHaveAttribute("aria-pressed", "true");
  await app.getByRole("button", { name: "Redo", exact: true }).click();
  await expect(app.getByRole("img", { name: /redacted/ })).toBeVisible();
  await ensureInpaintControlsOpen(app);
  await expect(app.getByRole("textbox", { name: "Inpaint instruction" })).toHaveValue("Keep this draft");
  await expect(app.getByRole("button", { name: /^2K/ })).toHaveAttribute("aria-pressed", "true");
});
