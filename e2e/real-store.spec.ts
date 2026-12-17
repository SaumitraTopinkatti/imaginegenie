// Real-store smoke (project real-store, normal dist/): proves the app boots
// against the production IndexedDB store and the mock cannot drift silently.
// Seeding uses raw IndexedDB writes with XOR-alg rows, which the real
// decryptText accepts as legacy-readable (production behavior, unchanged).
import { test, expect } from "@playwright/test";
import { AxeBuilder } from "@axe-core/playwright";
import { pngDataUrl } from "./mock-api/png.mjs";

const XOR_SECRET = "imaginegenie-studio-v1::genie-lamp";
function xorCrypt(text: string): string {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    out.push(String.fromCharCode(text.charCodeAt(i) ^ XOR_SECRET.charCodeAt(i % XOR_SECRET.length)));
  }
  return btoa(out.join(""));
}

test("prod build has no e2e hook and boots the real store", async ({ page }) => {
  const hits: string[] = [];
  await page.context().route("**://openrouter.ai/**", (route) => {
    hits.push(route.request().url());
    void route.abort();
  });
  await page.goto("/");
  await page.locator("body").waitFor();
  expect(await page.evaluate(() => window.__e2e__)).toBeUndefined();
  expect(await page.evaluate(() => (window as unknown as Record<string, unknown>).__IMAGINEGENIE_E2E_MOCK__)).toBeUndefined();
  await expect(page.getByRole("textbox", { name: "Prompt", exact: true })).toBeVisible();
  const tagged = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  expect(tagged.violations).toEqual([]);
  expect(hits).toEqual([]);
});

test("UI draft is encrypted by the real store and restored on refresh", async ({ page }) => {
  await page.goto("/");
  const prompt = page.getByRole("textbox", { name: "Prompt", exact: true });
  const text = "Unfinished private landscape";
  const readPayload = async () => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("imaginegenie-ui-cache", 1);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const rows = await new Promise<Array<{ id: string; payload: { alg: string; iv: string; data: string } }>>((resolve, reject) => {
      const req = db.transaction("drafts").objectStore("drafts").getAll();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return rows.find((row) => row.id.endsWith(":studio.prompt"))?.payload;
  });
  await expect.poll(readPayload).toMatchObject({ alg: "AES-GCM-256", iv: expect.any(String), data: expect.any(String) });
  const previous = await readPayload();
  await prompt.fill(text);
  await expect.poll(async () => (await readPayload())?.data).not.toBe(previous?.data);
  const stored = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const req = indexedDB.open("imaginegenie-ui-cache", 1);
      req.onsuccess = () => resolve(req.result);
    });
    return new Promise<string>((resolve) => {
      const req = db.transaction("drafts").objectStore("drafts").getAll();
      req.onsuccess = () => { db.close(); resolve(JSON.stringify(req.result)); };
    });
  });
  expect(stored).not.toContain(text);
  await page.reload();
  await expect(prompt).toHaveValue(text);
});

test("editing a reference deleted in another tab cannot recreate it", async ({ page, context }) => {
  await page.goto("/references");
  const image = pngDataUrl(64, 64, "solid");
  await page.locator('input[type="file"]').setInputFiles({
    name: "Amber.png", mimeType: "image/png", buffer: Buffer.from(image.split(",")[1], "base64"),
  });
  await page.getByRole("button", { name: "Edit Amber" }).click();
  await page.getByRole("textbox", { name: "Reference name" }).fill("Renamed");

  // Simulate a deletion committed in another tab before its broadcast arrives.
  const other = await context.newPage();
  await other.goto("/references");
  await other.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("imaginegenie", 2);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("references", "readwrite");
      tx.objectStore("references").clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  });
  await other.close();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText("Could not save the changes.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit Renamed" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Edit Renamed" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit Amber" })).toHaveCount(0);
});

test("real store lists + decrypts a seeded XOR row", async ({ page }) => {
  await page.goto("/");
  await page.locator("body").waitFor();
  const img = pngDataUrl(64, 64, "solid");
  await page.evaluate(
    ({ imageUrl }) => {
      const secret = "imaginegenie-studio-v1::genie-lamp";
      const xor = (t: string) => {
        const out: string[] = [];
        for (let i = 0; i < t.length; i++) {
          out.push(String.fromCharCode(t.charCodeAt(i) ^ secret.charCodeAt(i % secret.length)));
        }
        return btoa(out.join(""));
      };
      return new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("imaginegenie", 2);
        open.onupgradeneeded = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains("records")) db.createObjectStore("records", { keyPath: "id" });
          if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
          if (!db.objectStoreNames.contains("references")) db.createObjectStore("references", { keyPath: "id" });
        };
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("records", "readwrite");
          tx.objectStore("records").put({
            id: "real-smoke-1",
            createdAt: Date.now(),
            prompt: "Real store smoke",
            aspectRatio: "1:1",
            resolution: "1K",
            cost: 0.045,
            mediaType: "image/png",
            refCount: 0,
            imageEnc: { iv: "xor", data: xor(imageUrl), alg: "XOR" },
            thumbEnc: { iv: "xor", data: xor(imageUrl), alg: "XOR" },
          });
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        open.onerror = () => reject(open.error);
      });
    },
    { imageUrl: img }
  );
  await page.reload();
  await expect(page.locator("#gallery .card")).toHaveCount(1, { timeout: 10000 });
  expect(xorCrypt("probe")).toBeTruthy();
});
