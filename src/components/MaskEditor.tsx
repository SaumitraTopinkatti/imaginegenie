import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import Dialog from "./Dialog";
import { INPAINT_MAX_DIM, MASK_ALPHA, MASK_COLOR, REDACT_COLOR, maskHasAlpha } from "../lib/inpaint";
import { useCachedState } from "../lib/uiCache";

/**
 * Mask editor (D1/D2/D14). Plain Canvas 2D, no deps.
 *
 * Strokes are vectors (the source of truth) replayed at full opacity onto an
 * offscreen mask canvas; translucency applies only to the display overlay
 * (CSS opacity) and the exported marked copy (globalAlpha). Overlapping
 * strokes therefore stay a uniform tint instead of stacking darker.
 */

export interface MaskEditorHandle {
  exportImages(): Promise<{
    original: string;
    /** Clean base + opaque black over the dilated redact mask (= original when none). */
    sentOriginal: string;
    marked: string;
    width: number;
    height: number;
    redacted: boolean;
    /** Snapshot clones: later editor strokes never affect an in-flight run. */
    paintMask: HTMLCanvasElement;
    redactMask: HTMLCanvasElement;
  }>;
}

export interface MaskInfo {
  painted: boolean;
  coverage: number;
  hasRedaction: boolean;
}

interface Pt {
  x: number;
  y: number;
}

interface Stroke {
  mode: "paint" | "redact" | "erase";
  /** Brush diameter in working-grid px (converted from screen px at stroke start). */
  size: number;
  points: Pt[];
}

interface MaskHistory {
  source: string;
  strokes: Stroke[];
  redo: Stroke[];
}

function isMaskHistory(v: unknown): v is MaskHistory | null {
  if (v === null) return true;
  if (!v || typeof v !== "object") return false;
  const h = v as Partial<MaskHistory>;
  const validStroke = (s: Stroke) => s && ["paint", "redact", "erase"].includes(s.mode) &&
    Number.isFinite(s.size) && s.size > 0 && Array.isArray(s.points) && s.points.length > 0 &&
    s.points.every((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  return typeof h.source === "string" && Array.isArray(h.strokes) && Array.isArray(h.redo) &&
    h.strokes.every(validStroke) && h.redo.every(validStroke);
}
const isMode = (v: unknown): v is Stroke["mode"] => v === "paint" || v === "redact" || v === "erase";
const isBrushSize = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) &&
  v >= MIN_BRUSH_SCREEN && v <= MAX_BRUSH_SCREEN;

interface MaskEditorProps {
  /** Source image data URL. A change asks to discard strokes first (Dialog). */
  sourceUrl: string;
  sourceLabel: string;
  onMaskChange?: (info: MaskInfo) => void;
  onSourceLoaded?: (url: string) => void;
  onSourceRejected?: () => void;
  fresh?: boolean;
  /** Increment to close the discard confirm (tab switch hides the section
   *  but portals survive — InpaintTab bumps this when going hidden). */
  dismissDialogsSignal?: number;
}

const MIN_BRUSH_SCREEN = 4;
const MAX_BRUSH_SCREEN = 160;

/** Display-only diagonal hatch for redacted areas (sent bytes stay flat black). */
let hatchTile: HTMLCanvasElement | null = null;
function getHatchTile(): HTMLCanvasElement {
  if (hatchTile) return hatchTile;
  const tile = document.createElement("canvas");
  tile.width = 8;
  tile.height = 8;
  const ctx = tile.getContext("2d");
  if (ctx) {
    ctx.strokeStyle = "rgba(255, 255, 255, 0.5)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(-2, 6);
    ctx.lineTo(6, -2);
    ctx.moveTo(2, 10);
    ctx.lineTo(10, 2);
    ctx.stroke();
  }
  hatchTile = tile;
  return tile;
}

function encodeCanvas(canvas: HTMLCanvasElement): string {
  // Mirror the fileToDataUrl rule: PNG only when small, else JPEG ~0.92.
  const small = canvas.width * canvas.height < 900 * 900;
  return canvas.toDataURL(small ? "image/png" : "image/jpeg", 0.92);
}

function cloneCanvas(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = src.width;
  out.height = src.height;
  out.getContext("2d")?.drawImage(src, 0, 0);
  return out;
}

/** Union-of-8-shifts dilation, used to keep the withheld black under the edges. */
function dilateMask(mask: HTMLCanvasElement, radius: number): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = mask.width;
  out.height = mask.height;
  const ctx = out.getContext("2d");
  if (!ctx) return out;
  ctx.drawImage(mask, 0, 0);
  ctx.globalCompositeOperation = "lighten";
  const steps: Array<[number, number]> = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
  ];
  for (const [dx, dy] of steps) ctx.drawImage(mask, dx * radius, dy * radius);
  ctx.globalCompositeOperation = "source-over";
  return out;
}

const MaskEditor = forwardRef<MaskEditorHandle, MaskEditorProps>(function MaskEditor(
  { sourceUrl, sourceLabel, onMaskChange, onSourceLoaded, onSourceRejected, fresh = false, dismissDialogsSignal = 0 },
  ref
) {
  const baseRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const redactOverlayRef = useRef<HTMLCanvasElement>(null);
  const cursorRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  /** Offscreen working canvases at the source grid (long side ≤ 2048, D3). */
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const redactMaskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const strokesRef = useRef<Stroke[]>([]);
  const redoRef = useRef<Stroke[]>([]);
  const liveRef = useRef<Stroke | null>(null);
  const loadedUrlRef = useRef<string>("");
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [dims, setDims] = useState({ w: 0, h: 0 });
  const [mode, setMode] = useCachedState<Stroke["mode"]>("inpaint.brushMode", "paint", isMode);
  const [brushScreen, setBrushScreen] = useCachedState("inpaint.brushSize", 44, isBrushSize);
  const [history, setHistory] = useCachedState<MaskHistory | null>("inpaint.mask", null, isMaskHistory);
  const historyRef = useRef(history);
  historyRef.current = history;
  const loadSeq = useRef(0);
  const [version, setVersion] = useState(0); // stroke-history generation
  const [coverage, setCoverage] = useState(0);
  const [redactCoverage, setRedactCoverage] = useState(0);
  const [hasRedaction, setHasRedaction] = useState(false);
  const [pendingSource, setPendingSource] = useState<string | null>(null);
  const pendingSourceRef = useRef(pendingSource);
  pendingSourceRef.current = pendingSource;
  const sourceCallbacks = useRef({ onSourceLoaded, onSourceRejected });
  sourceCallbacks.current = { onSourceLoaded, onSourceRejected };
  // Size preview (N14): shown on every size change, fades ~900ms after last.
  const [previewVisible, setPreviewVisible] = useState(false);
  const previewTimer = useRef<number | null>(null);
  const previewRef = useRef(false);
  previewRef.current = previewVisible;
  const flashPreview = useCallback(() => {
    setPreviewVisible(true);
    if (previewTimer.current !== null) window.clearTimeout(previewTimer.current);
    previewTimer.current = window.setTimeout(() => {
      setPreviewVisible(false);
      previewTimer.current = null;
    }, 900);
  }, []);
  useEffect(
    () => () => {
      if (previewTimer.current !== null) window.clearTimeout(previewTimer.current);
    },
    []
  );
  // Tab switch while the discard confirm is open: portals survive hiding.
  useEffect(() => {
    if (dismissDialogsSignal > 0 && pendingSourceRef.current) {
      setPendingSource(null);
      sourceCallbacks.current.onSourceRejected?.();
    }
  }, [dismissDialogsSignal]);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const brushRef = useRef(brushScreen);
  brushRef.current = brushScreen;
  const maskChangeRef = useRef(onMaskChange);
  maskChangeRef.current = onMaskChange;

  /** Alpha stats on a 128px-downscaled copy: cheap enough to run per stroke. */
  const scanMask = useCallback((mask: HTMLCanvasElement | null): { coverage: number; any: boolean } => {
    if (!mask) return { coverage: 0, any: false };
    const probe = document.createElement("canvas");
    const s = 128;
    probe.width = s;
    probe.height = Math.max(1, Math.round((s * mask.height) / mask.width));
    const ctx = probe.getContext("2d", { willReadFrequently: true });
    if (!ctx) return { coverage: 0, any: false };
    ctx.drawImage(mask, 0, 0, probe.width, probe.height);
    const data = ctx.getImageData(0, 0, probe.width, probe.height).data;
    let hit = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) hit += 1;
    return { coverage: hit / (data.length / 4), any: hit > 0 };
  }, []);

  const notifyMask = useCallback(() => {
    const paint = scanMask(maskCanvasRef.current);
    const redact = scanMask(redactMaskCanvasRef.current);
    setCoverage(paint.coverage);
    setRedactCoverage(redact.coverage);
    setHasRedaction(redact.any);
    maskChangeRef.current?.({ painted: paint.any, coverage: paint.coverage, hasRedaction: redact.any });
  }, [scanMask]);

  /** Draw one stroke with a given composite op onto one canvas. */
  const strokePath = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      s: Stroke,
      fromIndex: number,
      op: GlobalCompositeOperation,
      style: string | CanvasPattern
    ) => {
      ctx.save();
      ctx.globalCompositeOperation = op;
      ctx.strokeStyle = style;
      ctx.fillStyle = style;
      ctx.lineWidth = Math.max(1, s.size);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      const pts = s.points;
      const start = Math.max(fromIndex, 0);
      if (start === 0 && pts.length === 1) {
        // Single tap stamps a dab (single-pointer path, WCAG 2.5.7).
        ctx.arc(pts[0].x, pts[0].y, Math.max(0.5, s.size / 2), 0, Math.PI * 2);
        ctx.fill();
      } else {
        const anchor = start === 0 ? pts[0] : pts[start - 1];
        ctx.moveTo(anchor.x, anchor.y);
        for (let i = start; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
        ctx.stroke();
      }
      ctx.restore();
    },
    []
  );

  /**
   * Apply a stroke to both masks. Each stroke punches its own path out of the
   * opposite mask (`destination-out`), so the masks stay disjoint by
   * construction: the last stroke wins and undo/redo/clear stay deterministic.
   */
  const applyStroke = useCallback(
    (s: Stroke, fromIndex: number) => {
      const paintMask = maskCanvasRef.current;
      const paintOverlay = overlayRef.current;
      const redactMask = redactMaskCanvasRef.current;
      const redactOverlay = redactOverlayRef.current;
      if (!paintMask || !paintOverlay || !redactMask || !redactOverlay) return;
      const pm = paintMask.getContext("2d");
      const po = paintOverlay.getContext("2d");
      const rm = redactMask.getContext("2d");
      const ro = redactOverlay.getContext("2d");
      if (!pm || !po || !rm || !ro) return;

      const erase = s.mode === "erase";
      const paint = s.mode === "paint";
      // Paint mask/overlay: paint adds red, redact/erase clear it.
      const paintOp: GlobalCompositeOperation = paint ? "source-over" : "destination-out";
      strokePath(pm, s, fromIndex, paintOp, MASK_COLOR);
      strokePath(po, s, fromIndex, paintOp, MASK_COLOR);
      // Redact mask/overlay: redact adds black, paint/erase clear it.
      const redactOp: GlobalCompositeOperation = erase || paint ? "destination-out" : "source-over";
      strokePath(rm, s, fromIndex, redactOp, REDACT_COLOR);
      strokePath(ro, s, fromIndex, redactOp, REDACT_COLOR);
      // Display hint only: hatch the just-painted redact content.
      if (!erase && !paint) {
        const pattern = ro.createPattern(getHatchTile(), "repeat");
        if (pattern) strokePath(ro, s, fromIndex, "source-over", pattern);
      }
    },
    [strokePath]
  );

  /** Full vector replay (D2): clear, then repaint every stroke. */
  const replay = useCallback(() => {
    const mask = maskCanvasRef.current;
    const overlay = overlayRef.current;
    const redactMask = redactMaskCanvasRef.current;
    const redactOverlay = redactOverlayRef.current;
    if (!mask || !overlay || !redactMask || !redactOverlay) return;
    const mctx = mask.getContext("2d");
    const octx = overlay.getContext("2d");
    const rmctx = redactMask.getContext("2d");
    const roctx = redactOverlay.getContext("2d");
    if (!mctx || !octx || !rmctx || !roctx) return;
    mctx.clearRect(0, 0, mask.width, mask.height);
    octx.clearRect(0, 0, overlay.width, overlay.height);
    rmctx.clearRect(0, 0, redactMask.width, redactMask.height);
    roctx.clearRect(0, 0, redactOverlay.width, redactOverlay.height);
    for (const s of strokesRef.current) applyStroke(s, 0);
  }, [applyStroke]);

  const loadSource = useCallback(
    async (url: string) => {
      const seq = ++loadSeq.current;
      setStatus("loading");
      try {
        const img = new Image();
        img.src = url;
        await img.decode();
        if (seq !== loadSeq.current) return;
        const scale = Math.min(1, INPAINT_MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight));
        const w = Math.max(1, Math.round(img.naturalWidth * scale));
        const h = Math.max(1, Math.round(img.naturalHeight * scale));
        const base = document.createElement("canvas");
        base.width = w;
        base.height = h;
        const bctx = base.getContext("2d");
        if (!bctx) throw new Error("Canvas not available.");
        bctx.drawImage(img, 0, 0, w, h);
        const mask = document.createElement("canvas");
        mask.width = w;
        mask.height = h;
        const redactMask = document.createElement("canvas");
        redactMask.width = w;
        redactMask.height = h;
        baseCanvasRef.current = base;
        maskCanvasRef.current = mask;
        redactMaskCanvasRef.current = redactMask;
        // A mask belongs to its exact source. Replaying it on another image
        // could expose a redacted area or edit the wrong pixels.
        const saved = fresh ? null : historyRef.current;
        strokesRef.current = saved?.source === url ? saved.strokes : [];
        redoRef.current = saved?.source === url ? saved.redo : [];
        if (saved?.source !== url) setHistory({ source: url, strokes: [], redo: [] });
        liveRef.current = null;
        loadedUrlRef.current = url;
        // Display canvases: React owns width/height attrs (setting them clears,
        // so the base is painted post-commit in the effect below). Clear both
        // overlays now for same-grid source swaps, where React won't reset them.
        overlayRef.current?.getContext("2d")?.clearRect(0, 0, overlayRef.current.width, overlayRef.current.height);
        redactOverlayRef.current
          ?.getContext("2d")
          ?.clearRect(0, 0, redactOverlayRef.current.width, redactOverlayRef.current.height);
        setDims({ w, h });
        setVersion((v) => v + 1);
        notifyMask();
        setStatus("ready");
        sourceCallbacks.current.onSourceLoaded?.(url);
      } catch {
        if (seq === loadSeq.current) {
          setStatus(loadedUrlRef.current ? "ready" : "error");
          if (loadedUrlRef.current) sourceCallbacks.current.onSourceRejected?.();
        }
      }
    },
    [notifyMask, setHistory, fresh]
  );

  // Source change: adopt directly when blank, else confirm via alertdialog.
  useEffect(() => {
    if (sourceUrl === loadedUrlRef.current) return;
    if (strokesRef.current.length === 0) {
      void loadSource(sourceUrl);
    } else {
      setPendingSource(sourceUrl);
    }
  }, [sourceUrl, loadSource]);

  useEffect(() => {
    if (loadedUrlRef.current === "") void loadSource(sourceUrl);
  }, []);

  // Paint the display base after React commits the grid size: assigning
  // width/height (directly or via re-render) clears the canvas, so drawing
  // must happen post-commit — never synchronously inside loadSource.
  useEffect(() => {
    if (dims.w === 0 || status === "loading") return;
    const base = baseCanvasRef.current;
    const baseEl = baseRef.current;
    if (!base || !baseEl) return;
    if (baseEl.width !== dims.w || baseEl.height !== dims.h) {
      baseEl.width = dims.w;
      baseEl.height = dims.h;
    }
    baseEl.getContext("2d")?.drawImage(base, 0, 0);
  }, [dims, status]);

  // The display canvases exist at their working size only after commit.
  useEffect(() => {
    if (status !== "ready") return;
    replay();
    notifyMask();
  }, [dims, status, replay, notifyMask]);

  const saveHistory = useCallback(() => {
    if (!loadedUrlRef.current) return;
    setHistory({
      source: loadedUrlRef.current,
      strokes: [...strokesRef.current],
      redo: [...redoRef.current],
    });
  }, [setHistory]);

  const eventPoint = useCallback((canvas: HTMLCanvasElement, clientX: number, clientY: number): Pt | null => {
    // Fresh rect per event: layout shifts (resize, sheet) must not skew mapping (N4a).
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: ((clientX - rect.left) * canvas.width) / rect.width,
      y: ((clientY - rect.top) * canvas.height) / rect.height,
    };
  }, []);

  // Native pointer listeners ({passive:false}) so mobile painting never
  // scrolls the page; touch-action:none covers the canvas only (D14).
  useEffect(() => {
    const canvas = overlayRef.current;
    if (!canvas) return;
    const toPoints = (e: PointerEvent): Pt[] => {
      const out: Pt[] = [];
      const native = e as PointerEvent & {
        getCoalescedEvents?: () => PointerEvent[];
      };
      const samples =
        typeof native.getCoalescedEvents === "function" && native.getCoalescedEvents().length > 0
          ? native.getCoalescedEvents()
          : [e];
      for (const s of samples) {
        const p = eventPoint(canvas, s.clientX, s.clientY);
        if (p) out.push(p);
      }
      return out;
    };
    const drawLiveSegment = (s: Stroke, from: number) => {
      applyStroke(s, from);
    };
    const onDown = (e: PointerEvent) => {
      if (!e.isPrimary) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (status !== "ready") return;
      e.preventDefault();
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* capture unsupported: stroke still works */
      }
      const pts = toPoints(e);
      if (pts.length === 0) return;
      const rect = canvas.getBoundingClientRect();
      const sizeImg =
        rect.width > 0 ? Math.max(1, (brushRef.current * canvas.width) / rect.width) : brushRef.current;
      const stroke: Stroke = { mode: modeRef.current, size: sizeImg, points: pts };
      liveRef.current = stroke;
      drawLiveSegment(stroke, 0);
    };
    const onMove = (e: PointerEvent) => {
      // Brush cursor preview (desktop): direct DOM move, no re-render.
      // Positioned from the OVERLAY canvas rect (D20) — the same frame the
      // paint mapping uses. The overlay is inset:0 in the wrap, so origins
      // match; containerRef must never be used for geometry (it includes
      // the toolbar, which used to push the ring a toolbar-height too low).
      const cursor = cursorRef.current;
      if (cursor) {
        const rect = canvas.getBoundingClientRect();
        if (e.pointerType === "mouse" && status === "ready" && !previewRef.current) {
          cursor.style.display = "block";
          const d = brushRef.current;
          cursor.style.width = `${d}px`;
          cursor.style.height = `${d}px`;
          cursor.style.transform = `translate(${e.clientX - rect.left - d / 2}px, ${e.clientY - rect.top - d / 2}px)`;
        } else {
          cursor.style.display = "none";
        }
      }
      const live = liveRef.current;
      if (!live || !e.isPrimary) return;
      e.preventDefault();
      const pts = toPoints(e);
      if (pts.length === 0) return;
      const from = live.points.length;
      live.points.push(...pts);
      drawLiveSegment(live, from);
    };
    const endStroke = (e: PointerEvent, commit: boolean) => {
      const live = liveRef.current;
      liveRef.current = null;
      if (!live || !e.isPrimary) return;
      if (!commit) {
        replay(); // pointercancel: drop the partial stroke
        return;
      }
      strokesRef.current.push(live);
      redoRef.current = [];
      setVersion((v) => v + 1);
      notifyMask();
      saveHistory();
    };
    const onUp = (e: PointerEvent) => endStroke(e, true);
    const onCancel = (e: PointerEvent) => endStroke(e, false);
    const onLeave = () => {
      if (cursorRef.current) cursorRef.current.style.display = "none";
    };
    canvas.addEventListener("pointerdown", onDown, { passive: false });
    canvas.addEventListener("pointermove", onMove, { passive: false });
    canvas.addEventListener("pointerup", onUp);
    canvas.addEventListener("pointercancel", onCancel);
    canvas.addEventListener("pointerleave", onLeave);
    return () => {
      canvas.removeEventListener("pointerdown", onDown);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("pointercancel", onCancel);
      canvas.removeEventListener("pointerleave", onLeave);
    };
  }, [status, eventPoint, applyStroke, replay, notifyMask, saveHistory]);

  const undo = useCallback(() => {
    const s = strokesRef.current.pop();
    if (!s) return;
    redoRef.current.push(s);
    replay();
    setVersion((v) => v + 1);
    notifyMask();
    saveHistory();
  }, [replay, notifyMask, saveHistory]);

  const redo = useCallback(() => {
    const s = redoRef.current.pop();
    if (!s) return;
    strokesRef.current.push(s);
    replay();
    setVersion((v) => v + 1);
    notifyMask();
    saveHistory();
  }, [replay, notifyMask, saveHistory]);

  const clear = useCallback(() => {
    if (strokesRef.current.length === 0) return;
    strokesRef.current = [];
    redoRef.current = [];
    replay();
    setVersion((v) => v + 1);
    notifyMask();
    saveHistory();
  }, [replay, notifyMask, saveHistory]);

  const setBrush = useCallback(
    (n: number) => {
      setBrushScreen(Math.min(MAX_BRUSH_SCREEN, Math.max(MIN_BRUSH_SCREEN, Math.round(n))));
      flashPreview();
    },
    [flashPreview]
  );

  // Wheel sizing (D22/N14): native listener {passive:false} on the Size
  // control only, so the page never scrolls under it. deltaMode normalised;
  // deltas accumulate (±50px → one ±2 step, Shift ×4) so trackpads glide
  // instead of jumping.
  const sizeWrapRef = useRef<HTMLLabelElement>(null);
  useEffect(() => {
    const el = sizeWrapRef.current;
    if (!el) return;
    let acc = 0;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= window.innerHeight;
      acc += dy;
      const step = e.shiftKey ? 8 : 2;
      while (acc >= 50) {
        acc -= 50;
        setBrushScreen((b) => Math.max(MIN_BRUSH_SCREEN, b - step));
        flashPreview();
      }
      while (acc <= -50) {
        acc += 50;
        setBrushScreen((b) => Math.min(MAX_BRUSH_SCREEN, b + step));
        flashPreview();
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [flashPreview]);

  // Shortcuts scoped to the editor container: never fire from the
  // instruction textarea (outside this tree).
  const onContainerKey = (e: React.KeyboardEvent) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if (!mod && e.key === "[") {
      setBrush(brushRef.current - 8);
    } else if (!mod && e.key === "]") {
      setBrush(brushRef.current + 8);
    }
  };

  useImperativeHandle(
    ref,
    () => ({
      // Everything below runs synchronously: masks and encodings are one
      // atomic snapshot, so later strokes never leak into an in-flight run.
      exportImages: async () => {
        const base = baseCanvasRef.current;
        const mask = maskCanvasRef.current;
        const redactMask = redactMaskCanvasRef.current;
        if (!base || !mask || !redactMask || loadedUrlRef.current === "")
          throw new Error("No source image loaded.");
        const width = base.width;
        const height = base.height;
        const original = encodeCanvas(base);
        const redacted = maskHasAlpha(redactMask);
        // Snapshot clones (the composite reads these, never the live canvases).
        const paintMask = cloneCanvas(mask);
        const redactSnapshot = cloneCanvas(redactMask);

        const marked = document.createElement("canvas");
        marked.width = width;
        marked.height = height;
        const ctx = marked.getContext("2d");
        if (!ctx) throw new Error("Canvas not available.");

        let sentOriginal = original;
        if (redacted) {
          const radius = Math.max(1, Math.round(Math.min(width, height) * 0.0015));
          const dilated = dilateMask(redactMask, radius);
          const black = document.createElement("canvas");
          black.width = width;
          black.height = height;
          const bctx = black.getContext("2d");
          if (!bctx) throw new Error("Canvas not available.");
          bctx.fillStyle = REDACT_COLOR;
          bctx.fillRect(0, 0, width, height);
          bctx.globalCompositeOperation = "destination-in";
          bctx.drawImage(dilated, 0, 0);

          const sent = document.createElement("canvas");
          sent.width = width;
          sent.height = height;
          const sctx = sent.getContext("2d");
          if (!sctx) throw new Error("Canvas not available.");
          sctx.drawImage(base, 0, 0);
          sctx.drawImage(black, 0, 0);
          sentOriginal = encodeCanvas(sent);

          // Black first, then the red overlay at MASK_ALPHA.
          ctx.drawImage(base, 0, 0);
          ctx.drawImage(black, 0, 0);
          ctx.save();
          ctx.globalAlpha = MASK_ALPHA;
          ctx.drawImage(mask, 0, 0);
          ctx.restore();
        } else {
          // Existing sequence: byte-identical to the no-redaction export.
          ctx.drawImage(base, 0, 0);
          ctx.save();
          ctx.globalAlpha = MASK_ALPHA;
          ctx.drawImage(mask, 0, 0);
          ctx.restore();
        }

        return {
          original,
          sentOriginal,
          marked: encodeCanvas(marked),
          width,
          height,
          redacted,
          paintMask,
          redactMask: redactSnapshot,
        };
      },
    }),
    []
  );

  const strokeCount = strokesRef.current.length;
  void version; // re-render trigger only; count is read from the ref
  const label =
    status === "ready"
      ? `Mask editor for ${sourceLabel}: ${strokeCount} stroke${strokeCount === 1 ? "" : "s"}, about ${Math.round(coverage * 100)}% of image marked` +
        (hasRedaction ? `, ${Math.round(redactCoverage * 100)}% redacted` : "")
      : `Mask editor for ${sourceLabel}`;

  return (
    <div ref={containerRef} className="mask-editor" onKeyDown={onContainerKey}>
      <div className="mask-toolbar" role="group" aria-label="Mask tools">
        <div className="seg seg-3" role="group" aria-label="Brush mode">
          <button
            type="button"
            className={mode === "paint" ? "active" : ""}
            aria-pressed={mode === "paint"}
            onClick={() => setMode("paint")}
          >
            Paint
          </button>
          <button
            type="button"
            className={mode === "redact" ? "active" : ""}
            aria-pressed={mode === "redact"}
            onClick={() => setMode("redact")}
          >
            Redact
          </button>
          <button
            type="button"
            className={mode === "erase" ? "active" : ""}
            aria-pressed={mode === "erase"}
            onClick={() => setMode("erase")}
          >
            Erase
          </button>
        </div>
        <label className="mask-size" ref={sizeWrapRef}>
          <span>
            Size <span aria-hidden="true">· {brushScreen}px</span>
          </span>
          <input
            type="range"
            min={MIN_BRUSH_SCREEN}
            max={MAX_BRUSH_SCREEN}
            step={2}
            value={brushScreen}
            aria-label={`Brush size, ${brushScreen} pixels on screen`}
            aria-valuetext={`${brushScreen} pixels`}
            style={
              {
                "--brush-pct": `${((brushScreen - MIN_BRUSH_SCREEN) / (MAX_BRUSH_SCREEN - MIN_BRUSH_SCREEN)) * 100}%`,
              } as CSSProperties
            }
            onChange={(e) => setBrush(Number(e.target.value))}
          />
        </label>
        <span className="mask-history">
          <button type="button" className="btn btn-small" onClick={undo} disabled={strokeCount === 0}>
            Undo
          </button>
          <button type="button" className="btn btn-small" onClick={redo} disabled={redoRef.current.length === 0}>
            Redo
          </button>
          <button type="button" className="btn btn-small btn-ghost" onClick={clear} disabled={strokeCount === 0}>
            Clear
          </button>
        </span>
      </div>
      <p className="mask-help">
        Red paints the edit area · Black hides an area from the AI (your original pixels are restored
        afterwards) · Erase clears both. Redaction covers the source image only — extra references are
        sent as-is.
      </p>
      <div className="mask-stage" role="img" aria-label={label}>
        {status === "loading" && <p className="mask-status">Loading image…</p>}
        {status === "error" && (
          <p className="mask-status" role="alert">
            Could not read that image. Pick another source.
          </p>
        )}
        <div className={status === "ready" ? "mask-canvas-wrap" : "mask-canvas-wrap is-hidden-canvas"}>
          <canvas ref={baseRef} className="mask-base" aria-hidden="true" width={dims.w} height={dims.h} />
          <canvas
            ref={overlayRef}
            className="mask-overlay"
            aria-hidden="true"
            width={dims.w}
            height={dims.h}
            style={{ opacity: MASK_ALPHA }}
          />
          <canvas
            ref={redactOverlayRef}
            className="mask-redact"
            aria-hidden="true"
            width={dims.w}
            height={dims.h}
          />
          <div ref={cursorRef} className="mask-cursor" aria-hidden="true" />
          {previewVisible && status === "ready" && (
            <div
              className="mask-size-preview"
              aria-hidden="true"
              style={{ width: brushScreen, height: brushScreen }}
            >
              <span className="mask-size-preview-label">{brushScreen} px</span>
            </div>
          )}
        </div>
      </div>
      {pendingSource !== null && (
        <Dialog
          role="alertdialog"
          labelledBy="discard-mask-title"
          describedBy="discard-mask-desc"
          onClose={() => {
            setPendingSource(null);
            sourceCallbacks.current.onSourceRejected?.();
          }}
          overlayClassName="overlay overlay-top overlay-thumb"
        >
          <h3 id="discard-mask-title">Discard mask?</h3>
          <p id="discard-mask-desc">Switching images clears the current paint strokes.</p>
          <div className="confirm-actions">
            <button type="button" className="btn btn-small" onClick={() => {
              setPendingSource(null);
              sourceCallbacks.current.onSourceRejected?.();
            }}>
              Keep painting
            </button>
            <button
              type="button"
              className="btn btn-small btn-danger"
              onClick={() => {
                const next = pendingSource;
                setPendingSource(null);
                void loadSource(next);
              }}
            >
              Discard
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
});

export default MaskEditor;
