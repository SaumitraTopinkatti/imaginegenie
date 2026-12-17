import { test, expect, seedLibrary, fillKey, ensureComposerOpen, marker } from "../fixtures";

test("restoring a deleted record with the same id shows it immediately", async ({ app }) => {
  await seedLibrary(app, { records: [{ prompt: "Restore deleted record" }] });
  await app.reload();
  await app.getByRole("button", { name: "Library", exact: true }).click();
  await app.getByRole("button", { name: "Back up library" }).click();
  await app.getByLabel("Passphrase", { exact: true }).fill("restore-test-99");
  await app.getByLabel("Confirm passphrase").fill("restore-test-99");
  const [download] = await Promise.all([
    app.waitForEvent("download"),
    app.getByRole("button", { name: "Download backup" }).click(),
  ]);
  const path = await download.path();
  await app.keyboard.press("Escape");
  await app.locator("#gallery").getByRole("button", { name: /Delete image/ }).click();
  await app.getByRole("alertdialog", { name: "Delete this image?" }).getByRole("button", { name: "Delete", exact: true }).click();
  await expect(app.locator("#gallery .card")).toHaveCount(0);
  await app.locator('input[type="file"][accept="application/json"]').setInputFiles(path!);
  await app.getByLabel("Passphrase", { exact: true }).fill("restore-test-99");
  await app.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(app.locator("#gallery .card")).toHaveCount(1);
  await expect(app.locator("#gallery")).toContainText("Restore deleted record");
});

test("remote deletion during reveal cannot reinsert a card", async ({ app }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "Grid reveal uses desktop layout");
  await app.addInitScript(() => {
    const timeout = window.setTimeout.bind(window);
    const pending: Array<() => void> = [];
    (window as unknown as { releaseReveal: () => void }).releaseReveal = () => pending.splice(0).forEach((fn) => fn());
    window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === 1100 && typeof handler === "function") {
        pending.push(() => handler(...args));
        return 0;
      }
      return timeout(handler, delay, ...args);
    }) as typeof window.setTimeout;
  });
  await seedLibrary(app, { records: [{ prompt: "Anchor" }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  const prompt = `Remote reveal ${marker("remote")}`;
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(prompt);
  await app.getByRole("button", { name: /Generate ·/ }).click();
  await expect(app.locator("#gallery .card.reveal")).toHaveCount(1, { timeout: 20000 });
  const second = await app.context().newPage();
  try {
    await second.goto("/");
    const card = second.locator("#gallery .card", { hasText: prompt });
    await expect(card).toHaveCount(1);
    await card.getByRole("button", { name: /Delete image/ }).click();
    await second.getByRole("alertdialog", { name: "Delete this image?" }).getByRole("button", { name: "Delete", exact: true }).click();
    await expect(app.locator("#gallery .card.reveal")).toHaveCount(0);
    await app.evaluate(() => (window as unknown as { releaseReveal: () => void }).releaseReveal());
    await expect(app.locator("#gallery .card")).toHaveCount(1);
    await expect(app.locator("#gallery")).not.toContainText(prompt);
  } finally {
    await second.close();
  }
});
