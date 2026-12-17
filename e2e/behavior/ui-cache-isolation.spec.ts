import type { Page } from "@playwright/test";
import { test, expect, ensureComposerOpen } from "../fixtures";

const sessionKey = "imaginegenie-ui-session-v1";

async function cachedPrompt(page: Page): Promise<string | null> {
  return page.evaluate(async (key) => {
    const session = sessionStorage.getItem(key);
    if (!session) return null;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("imaginegenie-ui-cache", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      const row = await new Promise<{ payload: { data: string } } | undefined>((resolve, reject) => {
        const req = db.transaction("drafts").objectStore("drafts").get(`${session}:studio.prompt`);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      return row ? JSON.parse(atob(row.payload.data)) as string : null;
    } finally {
      db.close();
    }
  }, sessionKey);
}

test("a cloned tab forks its drafts and each tab restores independently", async ({ app }) => {
  await ensureComposerOpen(app);
  const prompt = app.getByRole("textbox", { name: "Prompt", exact: true });
  await prompt.fill("Shared starting draft");
  await expect.poll(() => cachedPrompt(app)).toBe("Shared starting draft");
  const originalId = await app.evaluate((key) => sessionStorage.getItem(key), sessionKey);
  expect(originalId).toBeTruthy();

  // Opening a same-origin window with an opener clones sessionStorage, just
  // like the browser's Duplicate tab action. The original remains live.
  const [clone] = await Promise.all([
    app.waitForEvent("popup"),
    app.evaluate(() => { window.open("/", "_blank"); }),
  ]);
  try {
    await expect(clone.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("Shared starting draft");
    const cloneId = await clone.evaluate((key) => sessionStorage.getItem(key), sessionKey);
    expect(cloneId).toBeTruthy();
    expect(cloneId).not.toBe(originalId);
    await ensureComposerOpen(clone);
    await clone.getByRole("textbox", { name: "Prompt", exact: true }).fill("Clone draft");
    await prompt.fill("Original draft");
    await expect.poll(() => cachedPrompt(clone)).toBe("Clone draft");
    await expect.poll(() => cachedPrompt(app)).toBe("Original draft");
    await clone.reload();
    await app.reload();
    await expect(clone.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("Clone draft");
    await expect(app.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("Original draft");
  } finally {
    await clone.close();
  }
});

test("refresh preserves drafts when Web Locks are unavailable", async ({ app }) => {
  await app.addInitScript(() => {
    Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
  });
  await ensureComposerOpen(app);
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill("Fallback draft");
  await expect.poll(() => cachedPrompt(app)).toBe("Fallback draft");
  const before = await app.evaluate((key) => sessionStorage.getItem(key), sessionKey);
  await app.reload();
  await expect(app.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("Fallback draft");
  const after = await app.evaluate((key) => sessionStorage.getItem(key), sessionKey);
  expect(after).toBeTruthy();
  expect(after).not.toBe(before);
  await app.reload();
  await expect(app.getByRole("textbox", { name: "Prompt", exact: true })).toHaveValue("Fallback draft");
});
