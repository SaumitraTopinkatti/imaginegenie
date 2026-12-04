// Pass 2 audit fixes: inpaint Retry/copy, delete-during-reveal ghost,
// cross-tab clear fencing, backup gating. Roles/names only.
import type { Page } from "@playwright/test";
import {
  test,
  expect,
  seedLibrary,
  fillKey,
  ensureComposerOpen,
  marker,
} from "../fixtures";

async function openLibrary(app: Page) {
  // Mobile renders the composer as a covering sheet: drop it first.
  await app.keyboard.press("Escape");
  await app.getByRole("button", { name: "Library", exact: true }).click();
}

test("inpaint record: no Retry anywhere; Copy prompt copies the instruction", async ({ app }) => {
  const instruction = `inpaint instruction ${marker("instr")}`;
  await seedLibrary(app, {
    records: [
      {
        prompt: "wrapped provider prompt boilerplate",
        inpaint: { instruction, source: "generation", includedOriginal: true, composited: false },
      },
      { prompt: `studio anchor ${marker("anchor")}` },
    ],
  });
  await app.reload();
  // Newest-first: inpaint record leads, studio record follows.
  const cards = app.locator("#gallery .card");
  await expect(cards).toHaveCount(2);
  await expect(cards.first().getByRole("button", { name: /Retry image/ })).toHaveCount(0);
  await expect(cards.nth(1).getByRole("button", { name: /Retry image/ })).toHaveCount(1);

  // Lightbox: action row has no Retry; the dock collapses to 3 columns.
  await cards.first().getByRole("button", { name: /^Open image/ }).click();
  const lightbox = app.getByRole("dialog", { name: "Generation details" });
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator(".lb-actions").getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  // The mobile dock renders Retry too (display:none on desktop, skipped by role queries there).
  if (test.info().project.name === "mobile") {
    await expect(lightbox.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  }
  const dockClass = await lightbox.locator(".lb-dock").getAttribute("class");
  expect(dockClass ?? "").toContain("lb-dock-3");

  // Copy prompt carries the instruction, not the wrapped prompt.
  await app.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await lightbox.getByRole("button", { name: "Copy prompt" }).click();
  await expect(app.locator(".toasts").getByText("Prompt copied.")).toBeVisible();
  expect(await app.evaluate(() => navigator.clipboard.readText())).toBe(instruction);
  await app.keyboard.press("Escape");

  // Studio record still retries everywhere.
  await cards.nth(1).getByRole("button", { name: /^Open image/ }).click();
  await expect(lightbox).toBeVisible();
  await expect(lightbox.locator(".lb-actions").getByRole("button", { name: "Retry", exact: true })).toHaveCount(1);
  const dockClass2 = await lightbox.locator(".lb-dock").getAttribute("class");
  expect(dockClass2 ?? "").not.toContain("lb-dock-3");
});

test("delete during reveal: no ghost card, reload stays clean", async ({ app }) => {
  // A seeded anchor forces the grid layout: a lone slot would render the
  // hero path instead of a reveal card.
  await seedLibrary(app, { records: [{ prompt: "Reveal anchor" }] });
  await app.reload();
  const m = marker("ghost");
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(`ghost ${m} [[mock:delay,ms=2000]]`);
  await app.getByRole("button", { name: /Generate ·/ }).click();
  // Drop the composer sheet now: on mobile it covers the gallery, and the
  // reveal window (1.1s) is too short to close it afterwards.
  await app.keyboard.press("Escape");
  // The reveal card (result attached, merge pending) shows before the 1.1s merge.
  await expect(app.locator("#gallery .card.reveal")).toHaveCount(1, { timeout: 20000 });
  // The staggered entrance keeps the foot animating for most of that
  // window, defeating stability-gated clicks: dispatch the click atomically
  // in-page while the card is attached (same React handler, no round trip).
  await app
    .locator("#gallery .card.reveal")
    .getByRole("button", { name: /Delete image/ })
    .evaluate((el) => (el as HTMLElement).click());
  const confirm = app.getByRole("alertdialog", { name: "Delete this image?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  // Past the merge window the ghost must not come back: only the anchor
  // remains, and a reload must not resurrect anything.
  await app.waitForTimeout(1600);
  await expect(app.locator("#gallery .card")).toHaveCount(1);
  await expect(app.locator("#gallery").getByText("Reveal anchor")).toBeVisible();
  await expect(app.locator("#gallery").getByText(`ghost ${m}`)).toHaveCount(0);
  await app.reload();
  await expect(app.locator("#gallery .card")).toHaveCount(1);
  await expect(app.locator("#gallery").getByText(`ghost ${m}`)).toHaveCount(0);
});

test("cross-tab clear fencing: refused during another tab's run, works after", async ({ app }) => {
  await seedLibrary(app, { records: [{ prompt: "Fence anchor" }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  const second = await app.context().newPage();
  try {
    await second.goto("/");
    await second.locator("body").waitFor();
    // NOTE: no store reset here — the anchor must survive on both pages.
    await fillKey(second, "sk-or-test-ok");
    const m = marker("fence");
    await ensureComposerOpen(second);
    await second.getByRole("textbox", { name: "Prompt", exact: true }).fill(`fence run ${m} [[mock:delay,ms=20000]]`);
    await second.getByRole("button", { name: /Generate ·/ }).click();
    await expect(second.locator(".run-status")).toContainText(/running/, { timeout: 8000 });
    // This tab is idle, so the dialog path runs into the cross-tab
    // exclusive lock and must refuse.
    await openLibrary(app);
    await app.getByRole("button", { name: "Clear library" }).click();
    await app.getByRole("button", { name: "Continue" }).click();
    await app.getByLabel("Type DELETE to confirm").fill("DELETE");
    await app.getByRole("button", { name: "Delete all" }).click();
    await expect(app.locator(".toasts").getByText(/Another tab is generating/)).toBeVisible({ timeout: 8000 });
    await expect(app.locator("#gallery .card")).toHaveCount(1);
    // End the other tab's run: clear then succeeds.
    await second.getByRole("button", { name: "Cancel all" }).click();
    await expect(second.locator(".run-status")).toBeHidden({ timeout: 10000 });
    await openLibrary(app);
    await app.getByRole("button", { name: "Clear library" }).click();
    await app.getByRole("button", { name: "Continue" }).click();
    await app.getByLabel("Type DELETE to confirm").fill("DELETE");
    await app.getByRole("button", { name: "Delete all" }).click();
    await expect(app.locator(".toasts").getByText("Library cleared.")).toBeVisible({ timeout: 10000 });
    await expect(app.locator("#gallery .card")).toHaveCount(0);
  } finally {
    await second.close();
  }
});

test("backup menu fenced while a batch runs", async ({ app }) => {
  await seedLibrary(app, { records: [{ prompt: "Backup gate anchor" }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  const m = marker("backupgate");
  await ensureComposerOpen(app);
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(`gated backup ${m} [[mock:delay,ms=15000]]`);
  await app.getByRole("button", { name: /Generate ·/ }).click();
  await expect(app.locator(".run-status")).toContainText(/running/, { timeout: 8000 });
  await openLibrary(app);
  await expect(app.getByRole("button", { name: "Back up library" })).toBeDisabled();
  await expect(app.getByRole("button", { name: "Restore from backup" })).toBeDisabled();
  await app.keyboard.press("Escape");
  await ensureComposerOpen(app);
  await app.getByRole("button", { name: "Cancel all" }).click();
  await expect(app.locator(".run-status")).toBeHidden({ timeout: 10000 });
  await openLibrary(app);
  await expect(app.getByRole("button", { name: "Back up library" })).toBeEnabled();
  await expect(app.getByRole("button", { name: "Restore from backup" })).toBeEnabled();
});
