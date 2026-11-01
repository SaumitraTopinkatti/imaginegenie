// Inpaint redaction + raw view: third brush hides an area from the model,
// the saved composite restores the original pixels, and the result panel can
// show the raw model output. Roles/names + pixels only.
import type { Page } from "@playwright/test";
import {
  test,
  expect,
  seedLibrary,
  gotoTab,
  fillKey,
  paintStroke,
  marker,
  loggedWithPrompt,
  pickFirstGeneration,
  ensureInpaintControlsOpen,
  closeInpaintControls,
  type MockRequest,
} from "../fixtures";
import { pngDataUrl } from "../mock-api/png.mjs";

/** Brush modes live in the mask toolbar, behind the mobile sheet backdrop. */
async function setBrushMode(app: Page, name: "Paint" | "Redact" | "Erase") {
  await closeInpaintControls(app);
  await app.getByRole("button", { name, exact: true }).click();
}

function refsOf(r: MockRequest): string[] {
  const body = r.body as { input_references?: Array<{ image_url?: { url?: string } }> };
  return (body.input_references ?? []).map((e) => e.image_url?.url ?? "");
}

async function decodedDims(app: Page, url: string) {
  return app.evaluate(async (u: string) => {
    const img = new Image();
    img.src = u;
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  }, url);
}

async function resultSrc(app: Page): Promise<string> {
  return (await app.locator(".inpaint-result-img").getAttribute("src")) ?? "";
}

test("redaction withholds the area from the model and restores it on save", async ({ app }) => {
  const m = marker("inpaint-redact");
  const srcUrl = pngDataUrl(160, 160, "solid");
  await seedLibrary(app, { records: [{ prompt: "Redact source", imageUrl: srcUrl }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await gotoTab(app, "inpaint");
  await pickFirstGeneration(app);

  // Red edit area at y=0.25, withheld black area at y=0.75.
  await paintStroke(app, { x: 0.2, y: 0.25 }, { x: 0.8, y: 0.25 });
  await setBrushMode(app, "Redact");
  await paintStroke(app, { x: 0.2, y: 0.75 }, { x: 0.8, y: 0.75 });

  await ensureInpaintControlsOpen(app);
  await app.getByRole("textbox", { name: "Inpaint instruction" }).fill(`redact check ${m}`);
  await app.getByRole("button", { name: /Generate ·/ }).click();
  await expect(app.locator(".inpaint-result-img")).toBeVisible({ timeout: 20000 });

  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  const prompt = (reqs[0].body as { prompt: string }).prompt;
  expect(prompt).toContain("Flat black (#000000) areas are withheld");
  expect(prompt).toContain(`redact check ${m}`);

  const refs = refsOf(reqs[0]);
  expect(refs).toHaveLength(2);

  const resultUrl = await resultSrc(app);
  const outUrl = pngDataUrl(96, 96, "gradient");
  const check = await app.evaluate(
    async ({
      refUrls,
      result,
      src,
      out,
    }: {
      refUrls: string[];
      result: string;
      src: string;
      out: string;
    }) => {
      const load = async (u: string) => {
        const img = new Image();
        img.src = u;
        await img.decode();
        const c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        c.getContext("2d")!.drawImage(img, 0, 0);
        return c;
      };
      const px = (c: HTMLCanvasElement, fx: number, fy: number) => {
        const d = c
          .getContext("2d", { willReadFrequently: true })!
          .getImageData(Math.floor(c.width * fx), Math.floor(c.height * fy), 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      const dist = (a: number[], b: number[]) =>
        Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
      const [ref0, ref1, res, source, output] = await Promise.all([
        ...refUrls.map(load),
        load(result),
        load(src),
        load(out),
      ]);
      const redX = 0.5;
      const redY = 0.75;
      const paintX = 0.5;
      const paintY = 0.25;
      return {
        ref0Black: px(ref0, redX, redY).reduce((a, b) => a + b, 0),
        ref1Black: px(ref1, redX, redY).reduce((a, b) => a + b, 0),
        shift: dist(px(ref1, paintX, paintY), px(ref0, paintX, paintY)),
        compositeRestored: dist(px(res, redX, redY), px(source, redX, redY)),
        compositePaint: dist(px(res, paintX, paintY), px(output, paintX, paintY)),
      };
    },
    { refUrls: refs, result: resultUrl, src: srcUrl, out: outUrl }
  );

  // Both sent base images show flat black in the withheld area.
  expect(check.ref0Black).toBeLessThanOrEqual(30);
  expect(check.ref1Black).toBeLessThanOrEqual(30);
  // The marked copy is red-shifted only in the painted area.
  expect(check.shift).toBeGreaterThan(30);
  // Saved composite: original pixels restored under the withheld area...
  expect(check.compositeRestored).toBeLessThanOrEqual(40);
  // ...and the model output inside the paint area (JPEG tolerance).
  expect(check.compositePaint).toBeLessThanOrEqual(60);

  // Raw view: model output (96x96), then After restores the saved 160x160 composite.
  const rawBtn = app.getByRole("button", { name: "Raw model output" });
  await expect(rawBtn).toBeVisible();
  expect(await decodedDims(app, await resultSrc(app))).toEqual([160, 160]);
  await rawBtn.click();
  expect(await decodedDims(app, await resultSrc(app))).toEqual([96, 96]);
  await expect(app.getByText("Raw model output — not saved in the library.")).toBeVisible();
  await app.getByRole("button", { name: "After", exact: true }).click();
  expect(await decodedDims(app, await resultSrc(app))).toEqual([160, 160]);
});

test("redact-only does not start a run", async ({ app }) => {
  const m = marker("inpaint-redact-only");
  await seedLibrary(app, { records: [{ prompt: "Redact only source", imageUrl: pngDataUrl(128, 128, "solid") }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await gotoTab(app, "inpaint");
  await pickFirstGeneration(app);

  await setBrushMode(app, "Redact");
  await paintStroke(app, { x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 });
  await ensureInpaintControlsOpen(app);
  await app.getByRole("textbox", { name: "Inpaint instruction" }).fill(`redact only ${m}`);
  await app.getByRole("button", { name: /Generate ·/ }).click();

  await expect(app.locator("#inpaint-error")).toContainText("Paint the area to change first");
  expect(await loggedWithPrompt(m)).toEqual([]);
});

test("raw view shows the model output when pixel-exact composites", async ({ app }) => {
  await seedLibrary(app, { records: [{ prompt: "Raw view source", imageUrl: pngDataUrl(128, 128, "solid") }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await gotoTab(app, "inpaint");
  await pickFirstGeneration(app);
  await paintStroke(app, { x: 0.4, y: 0.4 }, { x: 0.6, y: 0.6 });
  await ensureInpaintControlsOpen(app);
  await app.getByRole("textbox", { name: "Inpaint instruction" }).fill("raw view check");
  await app.getByRole("button", { name: /Generate ·/ }).click();
  await expect(app.locator(".inpaint-result-img")).toBeVisible({ timeout: 20000 });

  const rawBtn = app.getByRole("button", { name: "Raw model output" });
  await expect(rawBtn).toBeVisible();
  expect(await decodedDims(app, await resultSrc(app))).toEqual([128, 128]);
  await rawBtn.click();
  expect(await decodedDims(app, await resultSrc(app))).toEqual([96, 96]);
  await expect(app.getByText("Raw model output — not saved in the library.")).toBeVisible();
  await app.getByRole("button", { name: "After", exact: true }).click();
  expect(await decodedDims(app, await resultSrc(app))).toEqual([128, 128]);
});

test("no raw view when the saved image is the model output", async ({ app }) => {
  await seedLibrary(app, { records: [{ prompt: "No raw source", imageUrl: pngDataUrl(128, 128, "solid") }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await gotoTab(app, "inpaint");
  await pickFirstGeneration(app);
  await paintStroke(app, { x: 0.3, y: 0.3 }, { x: 0.7, y: 0.3 });
  await ensureInpaintControlsOpen(app);
  await app.getByRole("textbox", { name: "Inpaint instruction" }).fill("no raw check");
  // Pixel-exact off + no redaction: the saved image IS the model output.
  await app.getByText("Advanced").click();
  await app.getByText("Keep unpainted area pixel-exact").click();
  await app.getByRole("button", { name: /Generate ·/ }).click();
  await expect(app.locator(".inpaint-result-img")).toBeVisible({ timeout: 20000 });

  await expect(app.getByRole("button", { name: "Raw model output" })).toHaveCount(0);
  await expect(app.getByRole("button", { name: "After", exact: true })).toBeVisible();
  await expect(app.getByRole("button", { name: "Before", exact: true })).toBeVisible();
});
