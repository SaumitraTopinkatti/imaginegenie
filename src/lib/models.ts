/**
 * Per-model capabilities table: the single source of truth for model
 * knowledge (aspects, ref caps, tiers, prices, request ids). Seedream 5.0
 * Pro is the default. Pure and DOM-free so Playwright can import it
 * directly in a unit spec.
 *
 * Caps below mirror the public OpenRouter capability API
 * (GET /api/v1/images/models + per-model /endpoints). Only resolution
 * tiers with published prices are exposed (Seedream 1.5K is omitted:
 * price ambiguous).
 */

export type ModelId = "seedream" | "seedream55" | "qwen" | "flux" | "riverflow" | "krea" | "recraft" | "muse";

/** One priced resolution tier. `send:false` = flat tier, never sent. */
export interface ResolutionTier {
  id: string;
  price: number;
  refPrice: number;
  send: boolean;
  /** Per-quality override price (e.g. FLUX High). Absent = price. */
  qualityPrice?: Record<string, number>;
}

export interface ModelCaps {
  id: ModelId;
  /** Provider request id sent as `model` in POST /images. */
  requestId: string;
  /** Older request ids that still resolve to this model (legacy rows). */
  legacyIds?: readonly string[];
  /** Full label (lightbox stat). */
  label: string;
  /** Short label (card tag, search). */
  short: string;
  aspects: readonly string[];
  /** 8 entries driving the shape grid layout. */
  mainAspects: readonly string[];
  minRefs: number;
  maxRefs: number;
  /** Priced tiers only; Recraft's single flat tier has send:false. */
  tiers: readonly ResolutionTier[];
  seed: boolean;
  /** Allowed quality values (e.g. FLUX Low/High). Absent = no quality. */
  quality?: readonly string[];
  defaultQuality?: string;
  /** Max serialized request bytes (Riverflow 4.5MB). Absent = no cap. */
  maxRequestBytes?: number;
  /** Attributed helper text shown under the model picker. */
  bestFor: string;
}

const SEEDREAM_ASPECTS = [
  "1:1", "1:2", "2:1", "2:3", "3:2", "3:4", "4:3", "4:5",
  "5:4", "9:16", "16:9", "9:19.5", "19.5:9", "9:20", "20:9",
  "9:21", "21:9", "auto",
] as const;

const SEEDREAM_MAIN = ["auto", "1:1", "4:5", "3:4", "9:16", "16:9", "3:2", "21:9"] as const;

export const MODELS: Record<ModelId, ModelCaps> = {
  seedream: {
    id: "seedream",
    requestId: "bytedance-seed/seedream-5-0-pro",
    legacyIds: ["bytedance-seed/seedream-5-0-pro-20260812"],
    label: "Seedream 5.0 Pro",
    short: "Seedream 5.0",
    aspects: SEEDREAM_ASPECTS,
    mainAspects: SEEDREAM_MAIN,
    minRefs: 0,
    maxRefs: 14,
    tiers: [
      { id: "1K", price: 0.045, refPrice: 0.003, send: true },
      { id: "2K", price: 0.09, refPrice: 0.003, send: true },
    ],
    seed: true,
    bestFor: "Lifelike people and cinematic scenes with precise multi-reference editing.",
  },
  seedream55: {
    id: "seedream55",
    requestId: "bytedance-seed/seedream-5-5",
    label: "Seedream 5.5",
    short: "Seedream 5.5",
    aspects: SEEDREAM_ASPECTS,
    mainAspects: SEEDREAM_MAIN,
    minRefs: 0,
    maxRefs: 10,
    tiers: [
      { id: "1K", price: 0.02, refPrice: 0.008, send: true },
      { id: "2K", price: 0.035, refPrice: 0.008, send: true },
    ],
    seed: true,
    bestFor: "Stable multi-reference edits that leave untouched areas intact, at lower cost.",
  },
  qwen: {
    id: "qwen",
    requestId: "qwen/qwen-image-3-pro",
    legacyIds: ["qwen/qwen-image-3-pro-20260805"],
    label: "Qwen Image 3 Pro",
    short: "Qwen",
    aspects: [
      "1:1", "1:2", "1:4", "2:1", "2:3", "3:2", "3:4", "4:1",
      "4:3", "4:5", "5:4", "9:16", "16:9",
    ],
    mainAspects: ["1:1", "4:5", "3:4", "9:16", "16:9", "3:2", "2:3", "5:4"],
    minRefs: 0,
    maxRefs: 3,
    tiers: [
      { id: "1K", price: 0.04, refPrice: 0.003, send: true },
      { id: "2K", price: 0.075, refPrice: 0.003, send: true },
    ],
    seed: true,
    bestFor: "Sharp short text and detailed bilingual layouts with strong world knowledge.",
  },
  flux: {
    id: "flux",
    requestId: "black-forest-labs/flux-3-1-image",
    label: "FLUX 3.1 Image",
    short: "FLUX",
    aspects: [
      "21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4", "1:1",
      "4:5", "3:4", "5:7", "2:3", "9:16", "1:2", "9:21", "auto",
    ],
    mainAspects: ["auto", "1:1", "4:5", "3:4", "9:16", "16:9", "3:2", "21:9"],
    minRefs: 0,
    maxRefs: 10,
    tiers: [
      { id: "1K", price: 0.015, refPrice: 0, send: true, qualityPrice: { low: 0.015, high: 0.03 } },
      { id: "1.5K", price: 0.024, refPrice: 0, send: true, qualityPrice: { low: 0.024, high: 0.042 } },
      { id: "2K", price: 0.04, refPrice: 0, send: true, qualityPrice: { low: 0.04, high: 0.06 } },
      { id: "2.5K", price: 0.066, refPrice: 0, send: true, qualityPrice: { low: 0.066, high: 0.13 } },
      { id: "3.5K", price: 0.089, refPrice: 0, send: true, qualityPrice: { low: 0.089, high: 0.203 } },
      { id: "4K", price: 0.11, refPrice: 0, send: true, qualityPrice: { low: 0.11, high: 0.28 } },
    ],
    seed: false,
    quality: ["low", "high"],
    defaultQuality: "low",
    bestFor: "Flexible 1K-4K photoreal generation with Low/High quality; very new release.",
  },
  riverflow: {
    id: "riverflow",
    requestId: "sourceful/riverflow-v2.6-pro",
    label: "Riverflow v2.6 Pro",
    short: "Riverflow",
    aspects: [
      "1:1", "4:3", "3:4", "3:2", "2:3", "5:4", "4:5",
      "16:9", "9:16", "21:9", "auto",
    ],
    mainAspects: ["auto", "1:1", "4:5", "3:4", "9:16", "16:9", "3:2", "21:9"],
    minRefs: 0,
    maxRefs: 10,
    tiers: [
      { id: "1K", price: 0.13, refPrice: 0, send: true },
      { id: "2K", price: 0.15, refPrice: 0, send: true },
      { id: "4K", price: 0.17, refPrice: 0, send: true },
    ],
    seed: false,
    maxRequestBytes: 4_500_000,
    bestFor: "Reasoned product and multi-step edits with accurate text; up to 4K.",
  },
  krea: {
    id: "krea",
    requestId: "krea/k3-edit",
    label: "Krea K3 Edit",
    short: "Krea",
    aspects: ["1:1", "4:3", "3:2", "16:9", "4:5", "2:3", "9:16"],
    mainAspects: ["1:1", "4:3", "3:2", "16:9", "4:5", "2:3", "9:16"],
    minRefs: 1,
    maxRefs: 8,
    tiers: [
      { id: "1K", price: 0.03, refPrice: 0.02, send: true },
      { id: "2K", price: 0.06, refPrice: 0.07, send: true },
    ],
    seed: true,
    bestFor: "Fast focused edits that keep labels, faces and composition intact.",
  },
  recraft: {
    id: "recraft",
    requestId: "recraft/recraft-v4.1-flash-v2",
    label: "Recraft V4.1 Flash V2",
    short: "Recraft",
    aspects: [
      "1:1", "2:1", "1:2", "3:2", "2:3", "4:3", "3:4",
      "5:4", "4:5", "16:9", "9:16", "auto",
    ],
    mainAspects: ["auto", "1:1", "4:5", "3:4", "9:16", "16:9", "3:2", "2:3"],
    minRefs: 0,
    maxRefs: 0,
    tiers: [{ id: "", price: 0.007, refPrice: 0, send: false }],
    seed: false,
    bestFor: "Fast, ultra-cheap drafts and short-text graphics; text-to-image only.",
  },
  muse: {
    id: "muse",
    requestId: "meta/muse-image-2",
    label: "Muse Image 2",
    short: "Muse",
    aspects: [
      "1:1", "1:2", "1:3", "1:4", "1:8", "2:1", "2:3", "3:1",
      "2.35:1", "3:2", "3:4", "4:1", "4:3", "4:5", "5:2", "5:4",
      "5:7", "7:5", "8:1", "9:16", "16:9", "9:19.5", "19.5:9",
      "9:20", "20:9", "9:21", "21:9",
    ],
    mainAspects: ["1:1", "4:5", "3:4", "9:16", "16:9", "3:2", "21:9", "2:3"],
    minRefs: 0,
    maxRefs: 10,
    tiers: [{ id: "", price: 0.01, refPrice: 0, send: false }],
    seed: false,
    bestFor: "Text-to-image and natural-language edits with consistent subjects and styles across references.",
  },
};

export const DEFAULT_MODEL: ModelId = "seedream";

/** Unknown/undefined request ids read as Seedream (legacy rows have no model). */
export function modelFor(requestId?: string): ModelCaps {
  if (requestId !== undefined) {
    const q = requestId.trim().toLowerCase();
    for (const m of Object.values(MODELS)) {
      if (m.requestId.toLowerCase() === q) return m;
      if (m.legacyIds?.some((l) => l.toLowerCase() === q)) return m;
    }
    // Short-label match so gallery search and future callers can resolve either form.
    for (const m of Object.values(MODELS)) {
      if (m.short.toLowerCase() === q || m.id === q) return m;
    }
  }
  return MODELS.seedream;
}

/** Tier by id (first tier when unknown). */
export function tierFor(caps: ModelCaps, resolution: string): ResolutionTier {
  return caps.tiers.find((t) => t.id === resolution) ?? caps.tiers[0];
}

/** True when the model takes a `resolution` body key (has a sending tier). */
export function supportsResolution(caps: ModelCaps): boolean {
  return caps.tiers.some((t) => t.send);
}

/** Image price for a tier id + optional quality (FLUX High). */
export function imagePrice(caps: ModelCaps, resolution: string, quality?: string): number {
  const tier = tierFor(caps, resolution);
  if (quality !== undefined && quality !== "" && tier.qualityPrice?.[quality] !== undefined) {
    return tier.qualityPrice[quality];
  }
  return tier.price;
}

/** Per-reference price at a tier id. */
export function refPrice(caps: ModelCaps, resolution: string): number {
  return tierFor(caps, resolution).refPrice;
}

/** Nearest sending tier id to a requested tier id — used for model-switch snaps.
 * Parses the K value from tier ids ("1K"→1, "3.5K"→3.5); smallest absolute
 * difference wins, first on tie. Returns "" when there are no sending tiers. */
export function nearestTierId(caps: ModelCaps, resolution: string): string {
  const sending = caps.tiers.filter((t) => t.send);
  if (sending.length === 0) return "";
  const target = parseK(resolution);
  if (target === null) return sending[0].id;
  let best = sending[0].id;
  let bestDist = Math.abs((parseK(sending[0].id) ?? target) - target);
  for (const t of sending.slice(1)) {
    const k = parseK(t.id);
    if (k === null) continue;
    const dist = Math.abs(k - target);
    if (dist < bestDist) {
      bestDist = dist;
      best = t.id;
    }
  }
  return best;
}

/** Numeric K value from a tier id ("1K"→1, "3.5K"→3.5); null when unparseable. */
function parseK(id: string): number | null {
  const m = /^(\d+(?:\.\d+)?)K$/.exec(id.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** Ordered union of every model's aspects (gallery filter + contract). */
export const ALL_ASPECTS: readonly string[] = (() => {
  const seen: string[] = [];
  for (const m of Object.values(MODELS)) {
    for (const a of m.aspects) {
      if (!seen.includes(a)) {
        // Keep "auto" last like the Seedream order.
        if (a === "auto") continue;
        seen.push(a);
      }
    }
  }
  seen.push("auto");
  return seen;
})();

/**
 * Nearest supported ratio to a w/h pair, compared in log space so 1:2 and
 * 2:1 are symmetric. Used for model-switch snaps ("auto" has no numeric
 * ratio — callers map it to 1:1 first).
 */
export function nearestSupportedAspect(w: number, h: number, aspects: readonly string[]): string {
  const target = w > 0 && h > 0 ? w / h : 1;
  const logTarget = Math.log(target);
  let best = aspects.includes("1:1") ? "1:1" : (aspects[0] ?? "1:1");
  let bestDist = Infinity;
  for (const label of aspects) {
    const parts = label.split(":");
    if (parts.length !== 2) continue;
    const n = Number(parts[0]);
    const d = Number(parts[1]);
    if (!Number.isFinite(n) || !Number.isFinite(d) || n <= 0 || d <= 0) continue;
    const dist = Math.abs(Math.log(n / d) - logTarget);
    if (dist < bestDist) {
      bestDist = dist;
      best = label;
    }
  }
  return best;
}
