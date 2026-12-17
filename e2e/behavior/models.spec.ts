// Multi-model behavior: Studio offers OpenRouter image models with
// per-model caps, controls and request shapes. Roles/names only.
import type { Page } from "@playwright/test";
import {
  test,
  expect,
  fillKey,
  seedLibrary,
  ensureComposerOpen,
  loggedWithPrompt,
  marker,
  gotoTab,
  paintStroke,
  pickFirstGeneration,
  ensureInpaintControlsOpen,
  awaitRevealSettled,
  chooseOption,
} from "../fixtures";
import { pngDataUrl } from "../mock-api/png.mjs";

const SEEDREAM_ID = "bytedance-seed/seedream-5-0-pro";
const SEEDREAM55_ID = "bytedance-seed/seedream-5-5";
const QWEN_ID = "qwen/qwen-image-3-pro";
const FLUX_ID = "black-forest-labs/flux-3-1-image";
const RIVERFLOW_ID = "sourceful/riverflow-v2.6-pro";
const KREA_ID = "krea/k3-edit";
const RECRAFT_ID = "recraft/recraft-v4.1-flash-v2";
const MUSE_ID = "meta/muse-image-2";

async function generate(app: Page, prompt: string) {
  await ensureComposerOpen(app);
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(prompt);
  await app.getByRole("button", { name: /Generate/ }).click();
}

const MODEL_LABELS: Record<string, string> = {
  seedream: "Seedream 5.0 Pro",
  seedream55: "Seedream 5.5",
  qwen: "Qwen Image 3 Pro",
  flux: "FLUX 3.1 Image",
  riverflow: "Riverflow v2.6 Pro",
  krea: "Krea K3 Edit",
  recraft: "Recraft V4.1 Flash V2",
  muse: "Muse Image 2",
};

async function selectModel(app: Page, id: string) {
  await ensureComposerOpen(app);
  await chooseOption(app, "Model", MODEL_LABELS[id]);
}

async function expectModelValue(app: Page, id: string) {
  await expect(app.getByRole("combobox", { name: "Model", exact: true })).toHaveAttribute("data-value", id);
}

test("default is Seedream on load", async ({ app }) => {
  const m = marker("model-default");
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await expectModelValue(app, "seedream");
  await generate(app, `default model ${m}`);
  await expect(app.locator(".toasts").getByText("Image ready")).toBeVisible({ timeout: 15000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  expect((reqs[0].body as Record<string, unknown>).model).toBe(SEEDREAM_ID);
});

test("Qwen single: snap, request id, tag, lightbox", async ({ app }) => {
  const m = marker("model-qwen1");
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await selectModel(app, "qwen");
  // auto isn't in Qwen's list: snaps to 1:1 with a toast.
  await expect(app.locator(".toasts").getByText(/isn't supported by Qwen/)).toBeVisible({ timeout: 8000 });
  await app.getByLabel("Seed (optional)").fill("7");
  await generate(app, `qwen single ${m}`);
  await expect(app.locator(".toasts").getByText("Image ready")).toBeVisible({ timeout: 15000 });
  await awaitRevealSettled(app);
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  const b = reqs[0].body as Record<string, unknown>;
  expect(b.model).toBe(QWEN_ID);
  expect(b.aspect_ratio).toBe("1:1");
  expect(b.seed).toBe(7);
  expect(b.n).toBe(1);
  await expect(app.locator("#gallery .card").getByText("Qwen", { exact: true }).first()).toBeVisible();
  // Lightbox shows the full model label.
  await app.locator("#gallery .card").first().getByRole("button", { name: /^Open image/ }).click();
  await expect(app.getByRole("dialog", { name: "Generation details" })).toBeVisible();
  await expect(app.getByRole("dialog", { name: "Generation details" }).getByText("Qwen Image 3 Pro")).toBeVisible();
});

test("Qwen count 3 fans out three n:1 Qwen calls", async ({ app }) => {
  const m = marker("model-qwen3");
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await selectModel(app, "qwen");
  await app.getByRole("button", { name: "More images" }).click();
  await app.getByRole("button", { name: "More images" }).click();
  await generate(app, `qwen fanout ${m}`);
  await expect(app.locator("#gallery .card")).toHaveCount(3, { timeout: 20000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(3);
  for (const r of reqs) {
    expect((r.body as Record<string, unknown>).model).toBe(QWEN_ID);
    expect((r.body as Record<string, unknown>).n).toBe(1);
  }
});

test("Qwen over-cap refs: blocked before POST, tray kept", async ({ app }) => {
  const refs = Array.from({ length: 6 }, (_, i) => pngDataUrl(48 + i, 48, "solid"));
  await seedLibrary(app, {
    records: [{ prompt: "Six ref anchor", refCount: 6, refImageUrls: refs }],
  });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  // Retry restores 6 refs under Seedream caps.
  await app.locator("#gallery .card").first().getByRole("button", { name: /Retry image/ }).click();
  await ensureComposerOpen(app);
  await selectModel(app, "qwen");
  const m = marker("model-overcap");
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(`over cap ${m}`);
  await app.getByRole("button", { name: /Generate/ }).click();
  await expect(app.locator("#gen-error")).toContainText("up to 3 references", { timeout: 8000 });
  expect(await loggedWithPrompt(m)).toHaveLength(0);
  // Tray untouched: switching back to Seedream unblocks.
  await selectModel(app, "seedream");
  await app.getByRole("button", { name: /Generate/ }).click();
  await expect(app.locator(".toasts").getByText("Image ready")).toBeVisible({ timeout: 20000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  expect((reqs[0].body as Record<string, unknown>).model).toBe(SEEDREAM_ID);
});

test("Qwen aspect grid: 1:4/4:1 in more, no 21:9", async ({ app }) => {
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await selectModel(app, "qwen");
  await expect(app.getByRole("button", { name: "More shapes (5)" })).toBeVisible({ timeout: 8000 });
  await app.getByRole("button", { name: "More shapes (5)" }).click();
  await expect(app.getByRole("button", { name: "1:4", exact: true })).toBeVisible();
  await expect(app.getByRole("button", { name: "4:1", exact: true })).toBeVisible();
  await expect(app.getByRole("button", { name: "Aspect ratio 21:9" })).toHaveCount(0);
});

test("model request contract table", async ({ app }) => {
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  const cases: Array<{
    id: string;
    model: string;
    aspect: string;
    resolution?: string;
    quality?: string;
  }> = [
    { id: "seedream", model: SEEDREAM_ID, aspect: "auto", resolution: "1K" },
    { id: "seedream55", model: SEEDREAM55_ID, aspect: "auto", resolution: "1K" },
    { id: "qwen", model: QWEN_ID, aspect: "1:1", resolution: "1K" },
    { id: "riverflow", model: RIVERFLOW_ID, aspect: "1:1", resolution: "1K" },
    { id: "flux", model: FLUX_ID, aspect: "1:1", resolution: "1K", quality: "low" },
    { id: "recraft", model: RECRAFT_ID, aspect: "1:1", resolution: undefined },
    { id: "muse", model: MUSE_ID, aspect: "1:1", resolution: undefined },
  ];
  for (const c of cases) {
    const m = marker(`model-table-${c.id}`);
    // The drawer closes after each success on mobile: reopen every round.
    await ensureComposerOpen(app);
    await chooseOption(app, "Model", MODEL_LABELS[c.id]);
    await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(`contract ${c.id} ${m}`);
    await app.getByRole("button", { name: /Generate/ }).click();
    // Prior success toasts can linger while the next request is still pending.
    await expect.poll(async () => (await loggedWithPrompt(m)).length, { timeout: 15000 }).toBe(1);
    await expect(app.locator(".run-status")).toHaveCount(0, { timeout: 15000 });
    const reqs = await loggedWithPrompt(m);
    expect(reqs, c.id).toHaveLength(1);
    const b = reqs[0].body as Record<string, unknown>;
    expect(b.model, `${c.id} model`).toBe(c.model);
    expect(b.n, `${c.id} n`).toBe(1);
    expect(b.aspect_ratio, `${c.id} aspect`).toBe(c.aspect);
    if (c.resolution === undefined) {
      expect("resolution" in b, `${c.id} no resolution`).toBe(false);
    } else {
      expect(b.resolution, `${c.id} resolution`).toBe(c.resolution);
    }
    if (c.quality === undefined) {
      expect("quality" in b, `${c.id} no quality`).toBe(false);
    } else {
      expect(b.quality, `${c.id} quality`).toBe(c.quality);
    }
    expect("seed" in b, `${c.id} no seed`).toBe(false);
    expect("input_references" in b, `${c.id} no refs`).toBe(false);
  }
});

test("FLUX quality, seedless and 4K", async ({ app }) => {
  const m = marker("model-flux");
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await app.getByLabel("Seed (optional)").fill("5");
  await selectModel(app, "flux");
  // Seedless: seed cleared with a toast, input + dice disabled.
  await expect(app.locator(".toasts").getByText(/doesn't use seeds/)).toBeVisible({ timeout: 8000 });
  await expect(app.getByLabel("Seed (optional)")).toBeDisabled();
  await expect(app.getByRole("button", { name: "Random seed" })).toBeDisabled();
  // Quality defaults to Low; switch High + 4K.
  await expect(app.getByRole("button", { name: /^Low/ })).toHaveAttribute("aria-pressed", "true");
  await app.getByRole("button", { name: /^High/ }).click();
  await app.getByRole("button", { name: /^4K/ }).click();
  await generate(app, `flux high ${m}`);
  await expect(app.locator(".toasts").getByText("Image ready")).toBeVisible({ timeout: 15000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  const b = reqs[0].body as Record<string, unknown>;
  expect(b.model).toBe(FLUX_ID);
  expect(b.resolution).toBe("4K");
  expect(b.quality).toBe("high");
  expect("seed" in b).toBe(false);
  expect(b.n).toBe(1);
});

test("Riverflow seedless with 4K tier", async ({ app }) => {
  const m = marker("model-riverflow");
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await app.getByLabel("Seed (optional)").fill("9");
  await selectModel(app, "riverflow");
  await expect(app.locator(".toasts").getByText(/doesn't use seeds/)).toBeVisible({ timeout: 8000 });
  await expect(app.getByLabel("Seed (optional)")).toBeDisabled();
  await app.getByRole("button", { name: /^4K/ }).click();
  await generate(app, `riverflow 4k ${m}`);
  await expect(app.locator(".toasts").getByText("Image ready")).toBeVisible({ timeout: 15000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  const b = reqs[0].body as Record<string, unknown>;
  expect(b.model).toBe(RIVERFLOW_ID);
  expect(b.resolution).toBe("4K");
  expect("seed" in b).toBe(false);
  expect("quality" in b).toBe(false);
});

test("Krea blocks below min refs, sends with one ref", async ({ app }) => {
  const m = marker("model-krea");
  await seedLibrary(app, {
    records: [{ prompt: "Krea ref anchor", refCount: 1, refImageUrls: [pngDataUrl(64, 64, "solid")] }],
  });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await ensureComposerOpen(app);
  await selectModel(app, "krea");
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(`krea edit ${m}`);
  await app.getByRole("button", { name: /Generate/ }).click();
  await expect(app.locator("#gen-error")).toContainText("at least 1 reference", { timeout: 8000 });
  expect(await loggedWithPrompt(m)).toHaveLength(0);
  // Load the seeded ref into the tray via retry, then generate. The open
  // composer sheet covers the gallery on mobile: dismiss it first.
  await app.keyboard.press("Escape");
  await app.locator("#gallery .card").first().getByRole("button", { name: /Retry image/ }).click();
  await ensureComposerOpen(app);
  await expectModelValue(app, "seedream");
  await selectModel(app, "krea");
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(`krea edit ${m}`);
  await app.getByRole("button", { name: /Generate/ }).click();
  await expect(app.locator(".toasts").getByText("Image ready")).toBeVisible({ timeout: 20000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  const b = reqs[0].body as Record<string, unknown>;
  expect(b.model).toBe(KREA_ID);
  expect(b.resolution).toBe("1K");
  expect((b.input_references as unknown[])).toHaveLength(1);
});

test("Recraft blocks stale refs, then text-only succeeds", async ({ app }) => {
  const m = marker("model-recraft");
  const refs = [pngDataUrl(48, 48, "solid"), pngDataUrl(49, 49, "solid")];
  await seedLibrary(app, {
    records: [{ prompt: "Recraft ref anchor", refCount: 2, refImageUrls: refs }],
  });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await app.locator("#gallery .card").first().getByRole("button", { name: /Retry image/ }).click();
  await ensureComposerOpen(app);
  await selectModel(app, "recraft");
  await expect(app.locator(".toasts").getByText(/text-to-image only/)).toBeVisible({ timeout: 8000 });
  // Dropzone, slots and library link hide; the note stays.
  await expect(app.getByText("takes no references")).toBeVisible();
  await expect(app.getByRole("button", { name: /Drop, browse/ })).toHaveCount(0);
  await app.getByRole("textbox", { name: "Prompt", exact: true }).fill(`recraft draft ${m}`);
  await app.getByRole("button", { name: /Generate/ }).click();
  await expect(app.locator("#gen-error")).toContainText("up to 0 references", { timeout: 8000 });
  expect(await loggedWithPrompt(m)).toHaveLength(0);
  // Stale thumbs survive (removable): drop them, then generate text-only.
  await app.getByRole("button", { name: "Remove reference 1" }).click();
  await app.getByRole("button", { name: "Remove reference 1" }).click();
  await app.getByRole("button", { name: /Generate/ }).click();
  await expect(app.locator(".toasts").getByText("Image ready")).toBeVisible({ timeout: 20000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  const b = reqs[0].body as Record<string, unknown>;
  expect(b.model).toBe(RECRAFT_ID);
  expect("resolution" in b).toBe(false);
  expect("input_references" in b).toBe(false);
  expect("quality" in b).toBe(false);
});

test("retry restores the record's model", async ({ app }) => {
  await seedLibrary(app, {
    records: [
      { prompt: "Qwen seed rec", model: QWEN_ID },
      { prompt: "Legacy seed rec" },
    ],
  });
  await app.reload();
  // NB: no ensureComposerOpen — on mobile the open sheet would cover the cards.
  await app.locator("#gallery .card").getByText("Qwen seed rec").isVisible();
  // Cards render newest-first; find each card's retry via its prompt snippet.
  const qwenCard = app.locator("#gallery .card", { hasText: "Qwen seed rec" }).first();
  await qwenCard.getByRole("button", { name: /Retry image/ }).click();
  await expectModelValue(app, "qwen");
  // Retry opens the composer sheet on mobile: close it before touching another card.
  await app.keyboard.press("Escape");
  const legacyCard = app.locator("#gallery .card", { hasText: "Legacy seed rec" }).first();
  await legacyCard.getByRole("button", { name: /Retry image/ }).click();
  await expectModelValue(app, "seedream");
});

test("card foot pins to the bottom across ragged meta rows", async ({ app }) => {
  // Mixed tag counts (6-tag inpaint + 4-tag plain) must not stagger the
  // foot: feet share a top edge within each grid row.
  const tallRefs = [pngDataUrl(48, 48, "solid"), pngDataUrl(49, 49, "solid")];
  await seedLibrary(app, {
    records: [
      {
        prompt: "Wrapped provider prompt for the tall meta card",
        refCount: 2,
        refImageUrls: tallRefs,
        inpaint: {
          instruction: "Tall meta instruction forcing a six-tag wrap",
          source: "image",
          includedOriginal: true,
          composited: true,
        },
      },
      { prompt: "Short meta no refs" },
    ],
  });
  await app.reload();
  const cards = app.locator("#gallery .card");
  await expect(cards).toHaveCount(2);
  const geom = await cards.evaluateAll((els) =>
    els.map((c) => {
      const r = c.getBoundingClientRect();
      const f = c.querySelector(".foot")!.getBoundingClientRect();
      const a = c.querySelector(".actions")!.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, footTop: f.top, footBottom: f.bottom, rightGap: r.right - a.right };
    })
  );
  // Group by grid row; single-column layouts pass vacuously.
  const rows = new Map<number, typeof geom>();
  for (const g of geom) {
    const key = [...rows.keys()].find((t) => Math.abs(t - g.top) < 4) ?? g.top;
    rows.set(key, [...(rows.get(key) ?? []), g]);
  }
  const multiRow = [...rows.values()].some((r) => r.length > 1);
  if (!multiRow) {
    // Single column: every foot still hugs its own card bottom.
    const gaps = geom.map((g) => g.bottom - g.footBottom);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(2);
    return;
  }
  for (const row of rows.values()) {
    if (row.length < 2) continue;
    const tops = row.map((g) => g.footTop);
    expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(3);
    const gaps = row.map((g) => g.rightGap);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(2);
  }
});
test("search qwen filters to Qwen records", async ({ app }) => {
  await seedLibrary(app, {
    records: [
      { prompt: "Sunny harbor", model: QWEN_ID },
      { prompt: "Foggy pier" },
    ],
  });
  await app.reload();
  await app.getByRole("textbox", { name: "Search prompts" }).fill("qwen");
  await expect(app.locator("#gallery .card")).toHaveCount(1);
  await expect(app.locator("#gallery .card").first()).toContainText("Sunny harbor");
});

test("inpaint still sends Seedream", async ({ app }) => {
  const m = marker("model-inpaint");
  await seedLibrary(app, { records: [{ prompt: "Inpaint source", imageUrl: pngDataUrl(192, 128, "solid") }] });
  await app.reload();
  await fillKey(app, "sk-or-test-ok");
  await gotoTab(app, "inpaint");
  await pickFirstGeneration(app);
  await paintStroke(app, { x: 0.3, y: 0.3 }, { x: 0.7, y: 0.3 });
  await ensureInpaintControlsOpen(app);
  await app.getByRole("textbox", { name: "Inpaint instruction" }).fill(`fix the roof ${m}`);
  await app.getByRole("button", { name: /Generate ·/ }).click();
  await expect(app.locator(".inpaint-result-img")).toBeVisible({ timeout: 20000 });
  const reqs = await loggedWithPrompt(m);
  expect(reqs).toHaveLength(1);
  expect((reqs[0].body as Record<string, unknown>).model).toBe(SEEDREAM_ID);
});
