// Unit spec for the model caps table + request-body pipeline. No `app`
// fixture: imports the pure modules directly (Playwright transpiles TS) and
// never touches the network. Desktop only: project-independent assertions.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALL_ASPECTS,
  MODELS,
  imagePrice,
  modelFor,
  nearestTierId,
  refPrice,
  supportsResolution,
  type ModelCaps,
  type ModelId,
} from "../../src/lib/models";
import { buildImageBody } from "../../src/lib/openrouter";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT = JSON.parse(readFileSync(join(HERE, "..", "model-contract.json"), "utf8")) as Record<
  string,
  { minRefs: number; maxRefs: number; aspects: string[]; resolutions: string[]; seed: boolean; quality: string[] }
>;

test.beforeEach(() => {
  test.skip(test.info().project.name !== "desktop", "model invariants: desktop only");
});

test("contract matches MODELS: no drift", () => {
  const ids = Object.keys(MODELS) as ModelId[];
  expect(ids).toHaveLength(8);
  const contractIds = Object.keys(CONTRACT).filter((k) => !k.startsWith("$"));
  expect(contractIds.sort()).toEqual(ids.map((id) => MODELS[id].requestId).sort());
  for (const id of ids) {
    const caps = MODELS[id];
    const c = CONTRACT[caps.requestId];
    expect(c.minRefs, `${id} minRefs`).toBe(caps.minRefs);
    expect(c.maxRefs, `${id} maxRefs`).toBe(caps.maxRefs);
    expect(c.aspects, `${id} aspects`).toEqual([...caps.aspects]);
    expect(c.resolutions, `${id} resolutions`).toEqual(caps.tiers.filter((t) => t.send).map((t) => t.id));
    expect(c.seed, `${id} seed`).toBe(caps.seed);
    expect(c.quality, `${id} quality`).toEqual(caps.quality ? [...caps.quality] : []);
  }
});

test("caps invariants hold for every model", () => {
  const seen = new Set<string>();
  for (const caps of Object.values(MODELS) as ModelCaps[]) {
    for (const key of [caps.requestId, caps.id, ...(caps.legacyIds ?? [])]) {
      expect(seen.has(key.toLowerCase()), `duplicate id ${key}`).toBe(false);
      seen.add(key.toLowerCase());
    }
    for (const a of caps.mainAspects) {
      expect(caps.aspects, `${caps.id} main ${a}`).toContain(a);
    }
    expect(caps.minRefs, `${caps.id} refs`).toBeLessThanOrEqual(caps.maxRefs);
    expect(caps.tiers.length, `${caps.id} tiers`).toBeGreaterThan(0);
    for (const t of caps.tiers) {
      expect(t.price, `${caps.id}/${t.id}`).toBeGreaterThan(0);
      expect(t.refPrice, `${caps.id}/${t.id} ref`).toBeGreaterThanOrEqual(0);
      if (t.qualityPrice) {
        for (const q of caps.quality ?? []) {
          expect(t.qualityPrice[q], `${caps.id}/${t.id}/${q}`).toBeGreaterThan(0);
        }
      }
    }
    expect(caps.bestFor.length, `${caps.id} bestFor`).toBeGreaterThan(0);
    if (caps.quality) {
      expect(caps.defaultQuality, caps.id).toBe(caps.quality[0]);
    }
  }
  expect(ALL_ASPECTS).toContain("auto");
});

test("nearestTierId snaps to the closest sending tier", () => {
  expect(nearestTierId(MODELS.krea, "3.5K")).toBe("2K");
  expect(nearestTierId(MODELS.seedream, "4K")).toBe("2K");
  expect(nearestTierId(MODELS.recraft, "1K")).toBe("");
  expect(nearestTierId(MODELS.recraft, "2K")).toBe("");
});

test("Qwen legacy id resolves to canonical caps", () => {
  expect(modelFor("qwen/qwen-image-3-pro-20260805").id).toBe("qwen");
  expect(modelFor("qwen/qwen-image-3-pro").id).toBe("qwen");
  expect(modelFor(undefined).id).toBe("seedream");
  expect(modelFor("nope").id).toBe("seedream");
});

test("buildImageBody exact keys per model", () => {
  const base = { prompt: "p", aspect_ratio: "1:1", resolution: "1K", refs: [] as string[] };
  let b = buildImageBody(MODELS.seedream, base);
  expect(b).toEqual({
    model: "bytedance-seed/seedream-5-0-pro",
    prompt: "p",
    n: 1,
    aspect_ratio: "1:1",
    resolution: "1K",
  });
  // Recraft: no resolution, no refs key.
  b = buildImageBody(MODELS.recraft, { prompt: "p", aspect_ratio: "auto", resolution: "1K", refs: [] });
  expect(b).toEqual({
    model: "recraft/recraft-v4.1-flash-v2",
    prompt: "p",
    n: 1,
    aspect_ratio: "auto",
  });
  expect("resolution" in b).toBe(false);
  // FLUX high quality at 4K.
  b = buildImageBody(MODELS.flux, {
    prompt: "p",
    aspect_ratio: "16:9",
    resolution: "4K",
    refs: [],
    quality: "high",
  });
  expect(b.quality).toBe("high");
  expect(b.resolution).toBe("4K");
  // Refs attach as input_references (Krea edit path).
  b = buildImageBody(MODELS.krea, { ...base, refs: ["data:image/png;base64,xx"] });
  expect(b.input_references).toHaveLength(1);
  expect(imagePrice(MODELS.flux, "4K", "high")).toBeCloseTo(0.28, 9);
  expect(imagePrice(MODELS.flux, "4K", "low")).toBeCloseTo(0.11, 9);
});

test("Muse supports ten references and its full aspect list at a flat price", () => {
  const refs = Array.from({ length: 10 }, (_, i) => `data:image/png;base64,${i}`);
  const params = { prompt: "edit", aspect_ratio: "1:8", resolution: "", refs };
  const body = buildImageBody(MODELS.muse, params);
  expect(body.model).toBe("meta/muse-image-2");
  expect(body.aspect_ratio).toBe("1:8");
  expect(body.input_references).toHaveLength(10);
  expect("resolution" in body).toBe(false);
  expect(imagePrice(MODELS.muse, "")).toBe(0.01);
  expect(refPrice(MODELS.muse, "")).toBe(0);
  expect(modelFor("meta/muse-image-2").id).toBe("muse");
  expect(() => buildImageBody(MODELS.muse, { ...params, refs: [...refs, refs[0]] })).toThrow(/up to 10 references/);
});

test("seedless models throw when a seed is passed", () => {
  for (const id of ["flux", "riverflow", "recraft", "muse"] as ModelId[]) {
    expect(() =>
      buildImageBody(MODELS[id], { prompt: "p", aspect_ratio: "1:1", resolution: "1K", refs: [], seed: 7 })
    ).toThrow(/does not support seeds/);
  }
  // Seedful models send it through.
  expect(buildImageBody(MODELS.qwen, { prompt: "p", aspect_ratio: "1:1", resolution: "2K", refs: [], seed: 7 }).seed).toBe(7);
  // Seedless never sends: undefined seed is dropped silently.
  expect("seed" in buildImageBody(MODELS.flux, { prompt: "p", aspect_ratio: "1:1", resolution: "1K", refs: [] })).toBe(false);
});

test("min/max refs enforced", () => {
  expect(() =>
    buildImageBody(MODELS.krea, { prompt: "p", aspect_ratio: "1:1", resolution: "1K", refs: [] })
  ).toThrow(/at least 1 reference/);
  expect(() =>
    buildImageBody(MODELS.qwen, {
      prompt: "p",
      aspect_ratio: "1:1",
      resolution: "1K",
      refs: ["a", "b", "c", "d"],
    })
  ).toThrow(/up to 3 references/);
  expect(() =>
    buildImageBody(MODELS.recraft, { prompt: "p", aspect_ratio: "1:1", resolution: "1K", refs: ["a"] })
  ).toThrow(/up to 0 references/);
});

test("riverflow oversize body throws with MB message", () => {
  const big = `data:image/png;base64,${"A".repeat(6 * 1024 * 1024)}`;
  expect(() =>
    buildImageBody(MODELS.riverflow, { prompt: "p", aspect_ratio: "1:1", resolution: "1K", refs: [big] })
  ).toThrow(/at most 4.5 MB/);
});

test("resolution/quality membership enforced", () => {
  expect(() =>
    buildImageBody(MODELS.seedream, { prompt: "p", aspect_ratio: "1:1", resolution: "4K", refs: [] })
  ).toThrow(/does not offer resolution/);
  expect(() =>
    buildImageBody(MODELS.qwen, { prompt: "p", aspect_ratio: "21:9", resolution: "1K", refs: [] })
  ).toThrow(/does not support shape/);
  expect(() =>
    buildImageBody(MODELS.flux, { prompt: "p", aspect_ratio: "1:1", resolution: "1K", refs: [], quality: "ultra" })
  ).toThrow(/needs a quality/);
  expect(supportsResolution(MODELS.recraft)).toBe(false);
  expect(supportsResolution(MODELS.seedream)).toBe(true);
  expect(refPrice(MODELS.seedream, "1K")).toBeCloseTo(0.003, 9);
});
