// Unit spec for the inpaint prompt contract (N3). No `app` fixture: this
// imports the pure module directly (Playwright transpiles TS) and never
// touches the network. Desktop only: the assertions are project-independent
// and running them 5x adds nothing.
import { test, expect } from "@playwright/test";
import {
  buildInpaintPrompt,
  inpaintCost,
  nearestAspect,
  normalizeInstruction,
  MAX_INSTRUCTION,
} from "../../src/lib/inpaint";

test.beforeEach(() => {
  test.skip(test.info().project.name !== "desktop", "prompt contract: desktop only");
});

test("variant A names two images by role and order", () => {
  const p = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal: true });
  expect(p).toContain("replace this with a basketball");
  expect(p).toContain("Two images");
  expect(p).toContain("the clean original image");
  expect(p).toContain("first");
  expect(p).toContain("second");
  expect(p).toContain("#FF0000");
  expect(p.length).toBeLessThan(1300);
});

test("variant B names one image, no first/second", () => {
  const p = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal: false });
  expect(p).toContain("replace this with a basketball");
  expect(p).toContain("One image is attached");
  expect(p).not.toMatch(/first|second/);
  expect(p).toContain("#FF0000");
  expect(p).toContain("with the tint removed");
  expect(p.length).toBeLessThan(1300);
});

test("instruction embedded verbatim, directives untouched", () => {
  const raw = "make it   teal\n[[mock:delay,ms=4000]]";
  const p = buildInpaintPrompt({ instruction: raw, includeOriginal: true });
  expect(p).toContain("«make it teal [[mock:delay,ms=4000]]»");
  expect(normalizeInstruction("  a\n\nb  ")).toBe("a b");
  expect(normalizeInstruction("x".repeat(2000)).length).toBe(MAX_INSTRUCTION);
});

test("nearestAspect pins explicit ratios", () => {
  expect(nearestAspect(1024, 1024).ratio).toBe("1:1");
  expect(nearestAspect(1920, 1080).ratio).toBe("16:9");
  const odd = nearestAspect(3000, 1000);
  expect(odd.ratio).toBe("21:9");
  expect(odd.error).toBeGreaterThan(0.03);
  expect(nearestAspect(1920, 1080).error).toBeLessThan(0.03);
});

test("inpaintCost matches the studio pricing pattern", () => {
  expect(inpaintCost("1K", 2)).toBeCloseTo(0.051, 9);
  expect(inpaintCost("2K", 1)).toBeCloseTo(0.093, 9);
  // Base 2 + 2 user refs: the count is simply the total sent.
  expect(inpaintCost("1K", 4)).toBeCloseTo(0.057, 9);
});

test("zero extra refs leaves the prompt byte-identical", () => {
  for (const includeOriginal of [true, false]) {
    const base = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal });
    expect(buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal, extraRefs: 0 })).toBe(base);
  }
});

test("redacted false/omitted is byte-identical to the unredacted prompt", () => {
  for (const includeOriginal of [true, false]) {
    const base = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal });
    expect(
      buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal, redacted: false })
    ).toBe(base);
    expect(
      buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal, redacted: undefined })
    ).toBe(base);
  }
});

test("redacted adds the withheld clause and rewrites the wording", () => {
  const a = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal: true, redacted: true });
  expect(a).toContain("Flat black (#000000) areas are withheld content");
  expect(a).toContain("replace this with a basketball");
  // A no longer talks about a clean original when areas are withheld.
  expect(a).not.toContain("clean original image");
  expect(a).toContain("first, the original image (withheld areas filled flat black)");
  expect(a.length).toBeLessThan(1800);

  const b = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal: false, redacted: true });
  expect(b).toContain("Flat black (#000000) areas are withheld content");
  expect(b).toContain("other areas are filled flat black");
  expect(b).toContain("the red overlay gone");
  expect(b).not.toMatch(/first|second/);
  expect(b.length).toBeLessThan(1800);

  // The clause is a trailing-space sentence: not glued to the next sentence.
  expect(a).toContain("not masked. \u201Cthis\u201D");
  expect(b).toContain("not masked. \u201Cthis\u201D");
});

test("redaction keeps extra-ref wording ordinal-safe for both variants", () => {
  const a = buildInpaintPrompt({
    instruction: "replace this with a basketball",
    includeOriginal: true,
    extraRefs: 2,
    redacted: true,
  });
  expect(a).toContain("The last 2 attached images are extra references for the red area only");
  expect(a).toMatch(/User instruction: «replace this with a basketball»$/);

  const b = buildInpaintPrompt({
    instruction: "replace this with a basketball",
    includeOriginal: false,
    extraRefs: 1,
    redacted: true,
  });
  expect(b).toContain("The last attached image is an extra reference for the red area only");
  expect(b).toMatch(/User instruction: «replace this with a basketball»$/);
});

test("extra refs: ordinal-safe wording for both variants, instruction stays last", () => {
  const a = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal: true, extraRefs: 1 });
  expect(a).toContain("The last attached image is an extra reference for the red area only");
  expect(a).toMatch(/Two images/);
  expect(a).toMatch(/User instruction: «replace this with a basketball»$/);
  expect(a.length).toBeLessThan(1300);

  const a2 = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal: true, extraRefs: 2 });
  expect(a2).toContain("The last 2 attached images are extra references for the red area only");
  expect(a2).toMatch(/User instruction: «replace this with a basketball»$/);

  const b = buildInpaintPrompt({ instruction: "replace this with a basketball", includeOriginal: false, extraRefs: 2 });
  expect(b).toContain("One image is attached");
  expect(b).toContain("The last 2 attached images are extra references for the red area only");
  expect(b).not.toMatch(/first|second/);
  expect(b).toMatch(/User instruction: «replace this with a basketball»$/);
  expect(b.length).toBeLessThan(1300);
});
