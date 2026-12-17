import { test, expect, seedLibrary, gotoTab } from "../fixtures";
import { pngDataUrl } from "../mock-api/png.mjs";

test("late reference resolution cannot reopen Inpaint after navigation", async ({ app }) => {
  // The mock store decodes its payloads with TextDecoder. Hold the full image
  // decode while allowing the separate thumbnail and UI cache to load.
  const image = pngDataUrl(96, 64, "solid");
  const thumb = pngDataUrl(32, 32, "solid");
  const { referenceIds } = await seedLibrary(app, {
    references: [{ name: "Delayed reference", imageUrl: image, thumbUrl: thumb }],
  });
  await app.addInitScript((target) => {
    const decode = TextDecoder.prototype.decode;
    const control = window as unknown as { decodeHeld: boolean; releaseDecode: () => void };
    TextDecoder.prototype.decode = function (...args: Parameters<TextDecoder["decode"]>) {
      const value = decode.apply(this, args);
      if (value !== target) return value;
      control.decodeHeld = true;
      // The mock's async decrypt function adopts this promise on return.
      return new Promise<string>((resolve) => {
        control.releaseDecode = () => resolve(value);
      }) as unknown as string;
    };
  }, image);
  await app.goto(`/inpaint?src=ref:${referenceIds[0]}`);
  await expect.poll(() => app.evaluate(() =>
    (window as unknown as { decodeHeld?: boolean }).decodeHeld === true
  )).toBe(true);
  await gotoTab(app, "studio");
  await app.evaluate(async () => {
    (window as unknown as { releaseDecode: () => void }).releaseDecode();
    // Let the pending async resolution and React effects settle.
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
  await expect(app).toHaveURL(/\/$/);
  await gotoTab(app, "inpaint");
  await expect(app.locator(".mask-overlay")).toHaveCount(0);
  await expect(app.getByRole("button", { name: "Choose image", exact: true }).first()).toBeVisible();
});
