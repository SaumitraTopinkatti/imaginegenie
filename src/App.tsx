import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ASPECT_RATIOS,
  buildImageBody,
  generateImage,
  looksLikeOpenRouterKey,
  maskKey,
  normalizeApiKey,
  testKey,
} from "./lib/openrouter";
import {
  DEFAULT_MODEL,
  MODELS,
  imagePrice,
  modelFor,
  nearestSupportedAspect,
  nearestTierId,
  refPrice,
  supportsResolution,
  type ModelCaps,
  type ModelId,
} from "./lib/models";
import {
  b64ToDataUrl,
  copyImageDataUrl,
  dataUrlToB64,
  downloadDataUrl,
  extForMediaType,
  fileToDataUrl,
  isAccepted,
  makeThumb,
} from "./lib/images";
import {
  BACKUP_MIN_PASSPHRASE,
  broadcastLibChanged,
  clearApiKeyPayload,
  clearRecords,
  cryptoDegraded,
  cryptoMode,
  decryptRecord,
  decryptText,
  deleteRecord,
  encryptText,
  exportBackup,
  importBackup,
  initCrypto,
  listRawRecords,
  loadApiKeyPayload,
  peekBackup,
  saveApiKeyPayload,
  saveRecord,
  subscribeLibChanged,
  uid,
} from "./lib/secureStore";
import {
  AlertIcon,
  BrushIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  DiceIcon,
  DownloadIcon,
  EyeIcon,
  EyeOffIcon,
  FolderIcon,
  GalleryIcon,
  HistoryIcon,
  KeyIcon,
  LockIcon,
  MonitorIcon,
  MoonIcon,
  SearchIcon,
  SparkIcon,
  SunIcon,
  UploadIcon,
} from "./components/icons";
import { NEXT_THEME, cycleThemePref, useThemePref, type ThemePref } from "./lib/theme";
import ReferencesTab from "./components/ReferencesTab";
import InpaintTab from "./components/InpaintTab";
import SelectMenu from "./components/SelectMenu";
import type { Generation, InpaintSource } from "./lib/types";
import {
  TAB_PATHS,
  inpaintSrcParam,
  parseInpaintSrc,
  tabFromPath,
  type InpaintSrcRef,
  type TabId,
} from "./lib/route";
import { listReferenceThumbs, loadReferenceImage } from "./lib/library";
import { navigate, onRoutePop, replaceUrl } from "./lib/historyLayers";
import { acquireActivity, withExclusiveActivity } from "./lib/activityLock";
import { useHistoryLayer } from "./lib/useHistoryLayer";
import { useSwipeDismiss } from "./lib/useSwipeDismiss";
import { useBottomSheet } from "./lib/useBottomSheet";
import { uiCacheFailed, useCachedState, useScrollCache, useWindowScrollCache } from "./lib/uiCache";
import DenoiseFrame from "./components/DenoiseFrame";
import Dialog, { hasOpenDialog } from "./components/Dialog";
import logoUrl from "./assets/logo.png";

/* ---------- types & constants ---------- */

interface Toast {
  id: number;
  kind: "ok" | "err" | "info";
  text: string;
  /** Sticky toasts (errors, one-time warnings) stay until dismissed. */
  sticky?: boolean;
}

/** Composer tray entry. The id is a stable per-session key so React never
 *  confuses two thumbnails (identical files share identical bytes). */
interface RefItem {
  id: string;
  url: string;
}

const cachedText = (v: unknown): v is string => typeof v === "string" && v.length <= 4000;
const cachedModel = (v: unknown): v is ModelId => typeof v === "string" && Object.prototype.hasOwnProperty.call(MODELS, v);
interface TextSelection { start: number; end: number }
const cachedSelection = (v: unknown): v is TextSelection => {
  if (!v || typeof v !== "object") return false;
  const s = v as Partial<TextSelection>;
  return Number.isInteger(s.start) && Number.isInteger(s.end) &&
    s.start! >= 0 && s.end! >= s.start! && s.end! <= 4000;
};
const cachedRefs = (v: unknown): v is RefItem[] => {
  if (!Array.isArray(v) || v.length > Math.max(...Object.values(MODELS).map((m) => m.maxRefs))) return false;
  const ids = new Set<string>();
  return v.every((r: unknown) => {
    if (!r || typeof r !== "object") return false;
    const item = r as Partial<RefItem>;
    if (typeof item.id !== "string" || ids.has(item.id) || typeof item.url !== "string" ||
        !/^data:image\/(png|jpeg|webp);base64,[a-z0-9+/=]+$/i.test(item.url)) return false;
    ids.add(item.id);
    return true;
  });
};

const MAX_PROMPT = 4000;
const MAX_COUNT = 4;
/** Cap on concurrent Studio batches: a 4th Generate shows an inline error. */
const MAX_ACTIVE_RUNS = 3;

/** In-flight generation slot. The placeholder and its result share one card:
 *  loading -> (denoise exit) -> revealing (staggered fade-in) -> merged. */
interface Slot {
  key: number;
  gen: Generation | null;
  revealing: boolean;
  epoch: number;
  /** Owning batch: lets concurrent runs settle only their own slots. */
  runId: string;
  /** Run start (ms): caption elapsed ticks from here, never a global clock. */
  startedAt: number;
  /** True once this slot's own request settled (success or failure). */
  done: boolean;
  /** Caption snapshotted at run start so mid-run picker changes never rewrite it. */
  label: string;
}

/** One concurrent Studio batch: its own controller, image count, start. */
interface Run {
  id: string;
  controller: AbortController;
  count: number;
  startedAt: number;
  /** Shared cross-tab activity lock, held for the run's whole lifetime. */
  release: () => void;
}

function clampCount(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX_COUNT, Math.max(1, Math.round(n)));
}

/* Concept shape picker: 8 visual slots up front, the rest behind "More shapes". */
/* Main-aspect grids come from the active model caps (caps.mainAspects). */

function ratioOf(label: string): number {
  if (label === "auto") return 1;
  const parts = label.split(":");
  const n = Number.parseFloat(parts[0]);
  const d = Number.parseFloat(parts[1]);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return 1;
  return n / d;
}

function shapeBox(label: string): { w: number; h: number; dashed: boolean } {
  if (label === "auto") return { w: 22, h: 22, dashed: true };
  const rt = ratioOf(label);
  const max = 28;
  const w = rt >= 1 ? max : Math.max(6, Math.round(max * rt));
  const h = rt >= 1 ? Math.max(6, Math.round(max / rt)) : max;
  return { w, h, dashed: false };
}

/**
 * Snap a (aspect, resolution, quality) triple to a model's caps. Used by
 * switchModel and retryGen so both funnel through one rule: aspect
 * (auto->1:1 else nearest), nearest sending tier, quality default/keep.
 */
function normalizeSelection(
  caps: ModelCaps,
  aspect: string,
  resolution: string,
  quality: string
): { aspect: string; resolution: string; quality: string } {
  let a = aspect;
  if (!caps.aspects.includes(a)) {
    a = aspect === "auto" ? "1:1" : nearestSupportedAspect(ratioOf(aspect), 1, caps.aspects);
    if (!caps.aspects.includes(a)) a = caps.aspects.includes("1:1") ? "1:1" : caps.aspects[0];
  }
  let r = resolution;
  if (supportsResolution(caps)) {
    if (!caps.tiers.some((t) => t.send && t.id === r)) {
      r = nearestTierId(caps, r);
    }
  } else {
    r = "";
  }
  let q = quality;
  if (caps.quality) {
    if (!caps.quality.includes(q)) q = caps.defaultQuality ?? caps.quality[0];
  } else {
    q = "";
  }
  return { aspect: a, resolution: r, quality: q };
}

/* Denoise loader grid: long side 16 cells, short side scaled (concept lib cards). */
function gridDims(label: string): { cols: number; rows: number } {
  const rt = ratioOf(label);
  const long = 16;
  return rt >= 1
    ? { cols: long, rows: Math.max(4, Math.round(long / rt)) }
    : { cols: Math.max(4, Math.round(long * rt)), rows: long };
}

const TABS: Array<{ id: TabId; label: string; Icon: (props: { size?: number }) => JSX.Element }> = [
  { id: "studio", label: "Studio", Icon: GalleryIcon },
  { id: "refs", label: "References", Icon: FolderIcon },
  { id: "inpaint", label: "Inpaint", Icon: BrushIcon },
];

function loadKey(): string {
  try {
    const env = (import.meta as unknown as { env: Record<string, string | undefined> }).env;
    return normalizeApiKey(env.VITE_OPENROUTER_API_KEY || "");
  } catch {
    return "";
  }
}

function fmtCost(n: number): string {
  if (!isFinite(n)) return "$0.00";
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(3)}`;
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

let toastId = 0;

interface GenCardProps {
  g: Generation;
  /** 1-based position in the grid: disambiguates repeated control names. */
  index: number;
  /** Staggered reveal after the denoise exit: image -> prompt -> chips -> foot. */
  reveal?: boolean;
  onOpen: (g: Generation) => void;
  onRetry: (g: Generation) => void;
  onCopy: (url: string) => void;
  onDownload: (g: Generation) => void;
  onDelete: (g: Generation) => void;
}

/* The card itself is a plain article: one real button (the thumb) opens the
 * lightbox, action buttons are siblings. No nested interactives, no key
 * forwarding — inner buttons keep their native Enter/Space behaviour. */
function GenCard({ g, index, reveal = false, onOpen, onRetry, onCopy, onDownload, onDelete }: GenCardProps) {
  // Inpaint records show the user's instruction (the stored prompt is the
  // wrapped provider prompt) plus an Inpaint tag.
  const snippet = g.inpaint?.instruction || g.prompt;
  return (
    <article className={reveal ? "card reveal" : "card"}>
      <button
        type="button"
        className={reveal ? "thumb r-img" : "thumb"}
        aria-label={`Open image ${index}: ${snippet.slice(0, 120) || "Generated image"}`}
        onClick={() => onOpen(g)}
      >
        <img src={g.thumbUrl} alt="" loading="lazy" />
        <span className="cost-tag">{fmtCost(g.cost)}</span>
      </button>
      <div className="body">
        <div className={reveal ? "prompt-snippet r-prompt" : "prompt-snippet"}>{snippet}</div>
        <div className={reveal ? "meta r-meta" : "meta"}>
          {g.inpaint && <span className="tag hl">Inpaint</span>}
          {/* Model tag on every card: same tag count per row keeps the grid uniform. */}
          <span className="tag">{modelFor(g.model).short}</span>
          <span className="tag">{g.aspectRatio}</span>
          {g.resolution && <span className="tag">{g.resolution}</span>}
          {g.quality && <span className="tag">{g.quality}</span>}
          <span className="tag">{g.mediaType.replace("image/", "")}</span>
          {g.refCount > 0 && (
            <span className="tag hl">+{g.refCount} ref</span>
          )}
        </div>
        <div className={reveal ? "foot r-foot" : "foot"}>
          <span className="time">{fmtTime(g.createdAt)}</span>
          <span className="actions">
            {/* No Retry for inpaint records: retryGen refuses them (money
                risk), so the button stays hidden everywhere. */}
            {!g.inpaint && (
            <button
              type="button"
              className="icon-btn"
              title={`Retry image ${index} with same settings`}
              aria-label={`Retry image ${index} with same settings`}
              onClick={(e) => {
                e.stopPropagation();
                onRetry(g);
              }}
            >
              <HistoryIcon size={15} />
            </button>
            )}
            <button
              type="button"
              className="icon-btn"
              title={`Copy image ${index}`}
              aria-label={`Copy image ${index}`}
              onClick={(e) => {
                e.stopPropagation();
                onCopy(g.imageUrl);
              }}
            >
              <CopyIcon size={15} />
            </button>
          <button
            type="button"
            className="icon-btn"
            title={`Download image ${index} ${extForMediaType(g.mediaType).toUpperCase()}`}
            aria-label={`Download image ${index} ${extForMediaType(g.mediaType).toUpperCase()}`}
            onClick={(e) => {
              e.stopPropagation();
              onDownload(g);
            }}
          >
              <DownloadIcon size={15} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={`Delete image ${index}`}
              aria-label={`Delete image ${index}`}
              onClick={(e) => {
                e.stopPropagation();
                onDelete(g);
              }}
            >
              <DeleteIcon size={15} />
            </button>
          </span>
        </div>
      </div>
    </article>
  );
}

const THEME_NAME: Record<ThemePref, string> = { system: "System", light: "Light", dark: "Dark" };
const THEME_ICON: Record<ThemePref, typeof MonitorIcon> = {
  system: MonitorIcon,
  light: SunIcon,
  dark: MoonIcon,
};

export default function App() {
  const themePref = useThemePref();
  const ThemeGlyph = THEME_ICON[themePref];
  const themeLabel = `Theme: ${THEME_NAME[themePref]}. Switch to ${THEME_NAME[NEXT_THEME[themePref]]}`;
  /* ----- api key ----- */
  const [apiKey, setApiKey] = useState<string>(() => loadKey());
  const [rememberKey, setRememberKey] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [keyMsg, setKeyMsg] = useState<{ text: string; kind: "ok" | "err" | "" }>({
    text: "",
    kind: "",
  });
  const [testing, setTesting] = useState(false);
  const [keyModalOpen, setKeyModalOpen] = useState(false);

  /* ----- composer ----- */
  const [prompt, setPrompt] = useCachedState("studio.prompt", "", cachedText);
  const [promptSelection, setPromptSelection] = useCachedState<TextSelection>("studio.promptSelection", { start: 0, end: 0 }, cachedSelection);
  const promptSelectionRef = useRef(promptSelection);
  promptSelectionRef.current = promptSelection;
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [modelId, setModelId] = useCachedState("studio.model", DEFAULT_MODEL, cachedModel);
  const caps = MODELS[modelId];
  const [aspect, setAspect] = useCachedState("studio.aspect", caps.aspects.includes("auto") ? "auto" : "1:1",
    (v): v is string => typeof v === "string" && caps.aspects.includes(v));
  const [resolution, setResolution] = useCachedState("studio.resolution", nearestTierId(caps, "1K"),
    (v): v is string => typeof v === "string" && (supportsResolution(caps) ? caps.tiers.some((t) => t.send && t.id === v) : v === ""));
  const [quality, setQuality] = useCachedState("studio.quality", caps.defaultQuality ?? "",
    (v): v is string => typeof v === "string" && (caps.quality ? caps.quality.includes(v) : v === ""));
  const [seedStr, setSeedStr] = useCachedState("studio.seed", "",
    (v): v is string => typeof v === "string" && v.length <= 32 && (caps.seed || v === ""));
  const [refs, setRefs] = useCachedState<RefItem[]>("studio.refs", [], cachedRefs);
  const refSeq = useRef(0);
  const newRefId = () => `r${Date.now().toString(36)}-${refSeq.current++}`;
  const toRefItems = (urls: string[]): RefItem[] =>
    urls.map((url) => ({ id: newRefId(), url }));
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  /* ----- generation: concurrent batches, no global lock ----- */
  const [countStr, setCountStr] = useCachedState("studio.count", "1",
    (v): v is string => typeof v === "string" && /^(?:[1-4])?$/.test(v));
  const [error, setError] = useState("");
  const [slots, setSlots] = useState<Slot[]>([]);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const epochRef = useRef(0);
  /** Preflight-only guard: React state hasn't flushed when a duplicate
   *  trigger (double-click, key repeat, duplicate keydown) lands. Released
   *  right after a batch registers, so a deliberate second batch is never
   *  blocked — only an identical re-submit inside the window is dropped. */
  const submitLock = useRef(false);
  const lastSubmitAt = useRef(0);
  /** Fingerprint of the last submit: time-only suppression eats legitimate
   *  fast re-submits (a second batch lands ~100ms after the first in e2e and
   *  under fast fingers), so a repeat counts as a duplicate only when the
   *  payload is unchanged too. Ref ids (not data URLs) keep it cheap. */
  const lastSubmitKey = useRef("");
  /** Active batches by run id. A ref (not state): reads stay synchronous in
   *  submit guards, unload warnings and the reload race. */
  const runsRef = useRef<Map<string, Run>>(new Map());
  /** Bumped on register/settle so runStats re-derives. */
  const [runsVersion, setRunsVersion] = useState(0);
  const runStats = useMemo(() => {
    const list = [...runsRef.current.values()];
    return {
      count: list.length,
      images: list.reduce((n, r) => n + r.count, 0),
    };
  }, [runsVersion]);
  /** Ticks the per-slot elapsed captions while any batch runs. */
  const [now, setNow] = useState(() => Date.now());
  /** Set by Cancel all: ids of runs absorbed into the single summary toast
   *  (per-run cancelled toasts stay suppressed for these ids). A set — not
   *  a counter — so a late settler can neither double-count nor leak. */
  const cancelSummary = useRef<Set<string>>(new Set());
  /** A library reload that landed mid-run defers until the last run ends. */
  const reloadPending = useRef(false);
  /** Ids deleted locally but not yet confirmed gone: reveal merges and stale
   *  reloads must not resurrect them (delete-during-reveal ghost). */
  const deletedIdsRef = useRef<Set<string>>(new Set());
  /** Bumped on every local library mutation: lets reloadLibrary drop stale
   *  in-flight reloads instead of clobbering just-saved records. */
  const librarySeqRef = useRef(0);
  /** Bumped on every reloadLibrary call: older in-flight reloads lose. */
  const reloadSeqRef = useRef(0);
  /** Inpaint run state (via InpaintTab onBusyChange): gates Clear with Studio. */
  const [inpaintBusy, setInpaintBusy] = useState(false);
  const runBusy = runStats.count > 0 || inpaintBusy;
  /** Monotonic slot-key suffix so two batches never share a React key. */
  const slotSeq = useRef(0);
  /** Mark the library mutated: stale in-flight reloads drop instead of apply. */
  const bumpLibrarySeq = useCallback(() => {
    librarySeqRef.current += 1;
  }, []);

  /* ----- library ----- */
  const [generations, setGenerations] = useState<Generation[]>([]);
  const [historyLoading, setHistoryLoading] = useState(true);
  const [alg, setAlg] = useState("…");
  /** Non-empty when AES is unavailable: writes + generation stay disabled. */
  const [degraded, setDegraded] = useState("");
  /** Ids of stored rows that no longer decrypt (key missing): deletable. */
  const [unreadableIds, setUnreadableIds] = useState<string[]>([]);
  const [search, setSearch] = useCachedState("studio.search", "", cachedText);
  const [aspectFilter, setAspectFilter] = useCachedState("studio.filter", "all",
    (v): v is string => typeof v === "string" && (v === "all" || ASPECT_RATIOS.includes(v)));
  const [lightbox, setLightbox] = useState<Generation | null>(null);
  const [drawerOpen, setDrawerOpen] = useCachedState("studio.sheetOpen", false,
    (v): v is boolean => typeof v === "boolean" && (!v ||
      ((tabFromPath(window.location.pathname) ?? "studio") === "studio" && window.matchMedia("(max-width: 900px)").matches)));
  const [pendingDelete, setPendingDelete] = useState<Generation | null>(null);
  const [clearStep, setClearStep] = useState<0 | 1 | 2>(0);
  const [clearText, setClearText] = useState("");
  const [clearing, setClearing] = useState(false);
  /* ----- passphrase backup dialog ----- */
  const [backupDialog, setBackupDialog] = useState<
    | null
    | { mode: "export" }
    | { mode: "import"; text: string; hasKeyWrap: boolean; inFile: number }
  >(null);
  const [backupPass, setBackupPass] = useState("");
  const [backupConfirm, setBackupConfirm] = useState("");
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupErr, setBackupErr] = useState("");
  const backupFirstInput = useRef<HTMLInputElement>(null);
  /** Full-size image viewer: a reference url, or a generation opened by
      clicking its lightbox image (same viewer, generation-aware actions). */
  const [viewer, setViewer] = useState<{ url: string; gen: Generation | null } | null>(null);
  // Mobile swipe-down dismisses the lightbox (body only when scrolled to top).
  const lbBodyRef = useRef<HTMLDivElement>(null);
  const lbBodySwipe = useSwipeDismiss({
    onDismiss: () => setLightbox(null),
    canStart: () => (lbBodyRef.current?.scrollTop ?? 0) === 0,
  });
  const lbHeadSwipe = useSwipeDismiss({ onDismiss: () => setLightbox(null) });
  // Mobile viewer: the image fills the screen, swipe-down anywhere on it goes back.
  const viewerSwipe = useSwipeDismiss({ onDismiss: () => setViewer(null) });
  const cancelRef = useRef<HTMLButtonElement>(null);
  const clearCancelRef = useRef<HTMLButtonElement>(null);
  const clearInputRef = useRef<HTMLInputElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const composerTopRef = useRef<HTMLDivElement>(null);
  const peekRef = useRef<HTMLButtonElement>(null);
  // Studio's sheet runs on the shared hook (same behaviour as the inline
  // effects it replaces): desktop auto-close, scroll lock, focus trap, Esc,
  // grab swipe, guarded focus return. The global Esc handler below also
  // closes the drawer (it owns the lightbox too) — harmless duplication.
  const { grabProps: composerGrabProps } = useBottomSheet({
    open: drawerOpen,
    setOpen: setDrawerOpen,
    sheetRef: asideRef,
    peekRef,
    initialFocusSelector: "textarea",
  });
  const [toasts, setToasts] = useState<Toast[]>([]);
  const importInput = useRef<HTMLInputElement>(null);

  /* ----- tabs ----- */
  // Initial render reads the URL so a deep link never flashes Studio first.
  const [tab, setTab] = useState<TabId>(() => tabFromPath(window.location.pathname) ?? "studio");
  const [navOpen, setNavOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const galleryRef = useRef<HTMLElement>(null);
  useWindowScrollCache(tab, tab !== "studio" || !historyLoading);
  useScrollCache("studio.gallery", galleryRef, tab === "studio" && !historyLoading);
  useScrollCache("studio.composer", composerTopRef, tab === "studio" && window.matchMedia("(min-width: 901px)").matches);
  useScrollCache("studio.sheet", asideRef, tab === "studio" && drawerOpen);
  useScrollCache("studio.promptScroll", promptRef, tab === "studio");
  useEffect(() => {
    if (tab !== "studio" || !promptRef.current) return;
    const el = promptRef.current;
    const { start, end } = promptSelectionRef.current;
    el.setSelectionRange(Math.min(start, el.value.length), Math.min(end, el.value.length));
  }, [tab]);
  /** Deep-linkable part of the inpaint URL (D18): kept in a ref, reported by
   *  InpaintTab via onInpaintSourceChange and set by entry points. */
  const inpaintSrcKey = useRef<{ kind: string; id?: string } | null>(null);
  const deepRequestSeq = useRef(0);
  /** Single funnel for every tab switch (routing rule): state + URL move
   *  together. Never call setTab directly. URL writes go through
   *  historyLayers so modal entries unwind before the route pushes. */
  const goTo = useCallback((id: TabId, opts?: { replace?: boolean }) => {
    deepRequestSeq.current += 1;
    deepResolved.current = null;
    setDeepSrc(null);
    setTab(id);
    setNavOpen(false);
    const want =
      id === "inpaint" ? `/inpaint${inpaintSrcParam(inpaintSrcKey.current)}` : TAB_PATHS[id];
    const cur = window.location.pathname + window.location.search;
    if (cur !== want) navigate(want, opts);
  }, []);
  /* ----- expose active tab for page-scroll locking (studio locks, refs scrolls) ----- */
  useEffect(() => {
    document.body.dataset.tab = tab;
    document.title =
      tab === "studio"
        ? "ImagineGenie — Studio"
        : tab === "refs"
          ? "ImagineGenie — References"
          : "ImagineGenie — Inpaint";
  }, [tab]);
  /* ----- land focus in the new section after switch (never steal it on load).
     Inpaint mounts one commit after its first switch (D10): re-run then. ----- */
  const firstTabRender = useRef(true);
  /* ----- inpaint stays mounted after first visit (D10): tab switches must not
     wipe strokes or orphan a paid result; hidden when inactive ----- */
  const [inpaintSeen, setInpaintSeen] = useState(
    () => tabFromPath(window.location.pathname) === "inpaint"
  );
  // Unknown path → Studio + canonical URL (never strand on a dead route).
  useEffect(() => {
    if (tabFromPath(window.location.pathname) === null) {
      replaceUrl("/");
    }
  }, []);
  // Back/forward: URL is the source of truth. Dialogs portal to body so they
  // survive the section going hidden — InpaintTab closes its own on hide.
  const [deepSrc, setDeepSrc] = useState<InpaintSrcRef | null>(() =>
    tabFromPath(window.location.pathname) === "inpaint"
      ? parseInpaintSrc(window.location.search)
      : null
  );
  // Back/forward across routes: historyLayers calls back only for user pops
  // that change the base URL (layer-only pops close modals, never route).
  useEffect(() => {
    return onRoutePop(() => {
      deepRequestSeq.current += 1;
      deepResolved.current = null;
      const t = tabFromPath(window.location.pathname);
      if (!t) {
        replaceUrl("/");
        setTab("studio");
        setNavOpen(false);
        return;
      }
      setTab(t);
      setNavOpen(false);
      setDeepSrc(t === "inpaint" ? parseInpaintSrc(window.location.search) : null);
    });
  }, []);
  useEffect(() => {
    if (tab === "inpaint") setInpaintSeen(true);
  }, [tab]);
  useEffect(() => {
    if (firstTabRender.current) {
      firstTabRender.current = false;
      return;
    }
    const el =
      tab === "studio"
        ? galleryRef.current
        : (document.getElementById(
            tab === "refs" ? "ref-library" : "inpaint-main"
          ) as HTMLElement | null);
    el?.focus({ preventScroll: true });
  }, [tab, inpaintSeen]);
  const [referenceCount, setReferenceCount] = useState(0);
  const [showMoreShapes, setShowMoreShapes] = useCachedState("studio.moreShapes", false,
    (v): v is boolean => typeof v === "boolean");
  const [libMenuOpen, setLibMenuOpen] = useState(false);
  const libMenuRef = useRef<HTMLDivElement>(null);
  const libMenuButtonRef = useRef<HTMLButtonElement>(null);
  const menuListRef = useRef<HTMLDivElement>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);

  /* ----- key resolution: working copy first, encrypted store on demand.
     Plaintext exists only while the modal is open or a request runs. ----- */
  const resolveKey = useCallback(async (): Promise<string> => {
    // Normalise on the way out: an already-stored mangled copy ("Bearer …",
    // quotes, whitespace) heals on use without re-entry.
    const clean = normalizeApiKey(apiKey);
    if (clean) return clean;
    if (!rememberKey) return "";
    try {
      const stored = await loadApiKeyPayload();
      if (!stored) return "";
      return normalizeApiKey(await decryptText(stored));
    } catch {
      return "";
    }
  }, [apiKey, rememberKey]);

  const openKeyModal = useCallback(() => {
    setKeyMsg({ text: "", kind: "" });
    // Remembered key materializes only for viewing; closing drops it again.
    if (rememberKey && !apiKey.trim()) {
      void resolveKey().then((k) => {
        if (k) setApiKey(k);
      });
    }
    setKeyModalOpen(true);
  }, [apiKey, rememberKey, resolveKey]);

  const closeKeyModal = useCallback(() => {
    setKeyModalOpen(false);
    // Drop the working copy; the encrypted copy stays as the store of record.
    if (rememberKey) setApiKey("");
  }, [rememberKey]);

  /* ----- key modal: Dialog moves focus in, traps Tab, layered-Esc, returns focus ----- */

  /* ----- side drawer: Esc closes it, focus moves in on open ----- */
  // Back closes it too (same rule as dialogs and sheets).
  useHistoryLayer(navOpen, () => setNavOpen(false));
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setNavOpen(false);
    };
    document.addEventListener("keydown", onKey);
    navRef.current?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("keydown", onKey);
      // Return focus to the hamburger when the drawer owned it (section
      // switches move focus to the section instead via goTo).
      const active = document.activeElement;
      if (active && navRef.current?.contains(active)) {
        navToggleRef.current?.focus({ preventScroll: true });
      }
    };
  }, [navOpen]);

  /* ----- library menu: click-away + Esc closes it, focus in on open ----- */
  useEffect(() => {
    if (!libMenuOpen) return;
    menuListRef.current?.querySelector("button")?.focus({ preventScroll: true });
    const onDown = (e: PointerEvent) => {
      if (!libMenuRef.current?.contains(e.target as Node)) setLibMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setLibMenuOpen(false);
        libMenuButtonRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [libMenuOpen]);

  /** Arrow/Home/End navigation inside the Library disclosure list. */
  const onMenuKey = (e: ReactKeyboardEvent) => {
    const items = Array.from(
      menuListRef.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? []
    );
    if (items.length === 0) return;
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      (items[i + 1] ?? items[0]).focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      (items[i - 1] ?? items[items.length - 1]).focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1].focus();
    }
  };

  const pushToast = useCallback((kind: Toast["kind"], text: string, opts?: { sticky?: boolean }) => {
    const id = ++toastId;
    // Errors and one-time warnings persist until dismissed; confirmations
    // auto-dismiss. Hover/focus pause is unnecessary for sticky items.
    const sticky = opts?.sticky ?? kind === "err";
    setToasts((t) => [...t.slice(-3), { id, kind, text, sticky }]);
    if (!sticky) {
      window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
    }
  }, []);

  const cacheWarningShown = useRef(false);
  useEffect(() => {
    const warn = () => {
      if (cacheWarningShown.current || cryptoDegraded()) return;
      cacheWarningShown.current = true;
      pushToast("err", "UI drafts could not be saved on this device. Changes may not survive a refresh.");
    };
    window.addEventListener("imaginegenie-ui-cache-error", warn);
    if (uiCacheFailed()) warn();
    return () => window.removeEventListener("imaginegenie-ui-cache-error", warn);
  }, [pushToast]);

  const dismissToast = useCallback((id: number) => {
    setToasts((t) => t.filter((x) => x.id !== id));
  }, []);

  /* ----- totals (derived in-memory; the old write-only localStorage copy is gone) ----- */
  const totals = useMemo(() => {
    const spend = generations.reduce((s, g) => s + (g.cost || 0), 0);
    const refTotal = generations.reduce((s, g) => s + (g.refCount || 0), 0);
    return {
      images: generations.length,
      spend,
      avg: generations.length ? spend / generations.length : 0,
      refs: refTotal,
    };
  }, [generations]);

  /* ----- library reload: re-list IDB + decrypt (used by boot/import/clear/cross-tab) ----- */
  const reloadLibrary = useCallback(
    async (opts?: { silent?: boolean }): Promise<number> => {
      // Capture both clocks: a local mutation (save/delete/clear/import)
      // or a newer reload landing mid-flight makes this view stale.
      const seqAt = librarySeqRef.current;
      const reqAt = ++reloadSeqRef.current;
      const isStale = () =>
        librarySeqRef.current !== seqAt || reloadSeqRef.current !== reqAt;
      try {
        const raw = await listRawRecords();
        // A batch is mid-flight: its saves land via slot merge, and a reload
        // now would drop pending ids from `visible`. Defer instead — the
        // last run to settle triggers one silent reload when pending.
        // (Studio runs only: inpaint merges straight into state, so an
        // inpaint run alone must never defer a reload.)
        if (runsRef.current.size > 0 || isStale()) {
          if (runsRef.current.size > 0) reloadPending.current = true;
          return -1;
        }
        const out: Generation[] = [];
        const bad: string[] = [];
        for (const r of raw) {
          try {
            const { imageUrl, thumbUrl, refUrls } = await decryptRecord(r);
            out.push({
              id: r.id,
              createdAt: r.createdAt,
            prompt: r.prompt,
            aspectRatio: r.aspectRatio,
            resolution: r.resolution,
            quality: r.quality,
            cost: r.cost,
              mediaType: r.mediaType,
              refCount: r.refCount,
              seed: r.seed,
              imageUrl,
              thumbUrl,
              refUrls,
              inpaint: r.inpaint,
              model: r.model,
            });
          } catch {
            // Undecryptable (key missing or corrupt): counted, never silent.
            if (typeof r?.id === "string") bad.push(r.id);
          }
        }
        // Decrypt took a while: a batch may have started meanwhile, or a
        // local mutation (or a newer reload) landed after the list above.
        // Applying now would clobber a just-saved record or resurrect a
        // just-deleted one — drop instead.
        if (runsRef.current.size > 0 || isStale()) {
          if (runsRef.current.size > 0) reloadPending.current = true;
          return -1;
        }
        const live = out.filter((g) => !deletedIdsRef.current.has(g.id));
        const ids = new Set(live.map((g) => g.id));
        setGenerations(live);
        // A record deleted remotely mid-reveal must not keep haunting its
        // slot: drop slots whose result is absent from the reloaded ids.
        setSlots((prev) => prev.filter((s) => !s.gen || ids.has(s.gen.id)));
        setUnreadableIds(bad);
        return live.length;
      } catch {
        if (!opts?.silent) pushToast("err", "Could not open encrypted library.");
        return -1;
      }
    },
    [pushToast]
  );

  /* ----- boot: key env note + decrypt library ----- */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const mode = await initCrypto();
      if (cancelled) return;
      setAlg(mode === "AES-GCM-256" ? "AES-GCM-256" : cryptoMode());
      setDegraded(cryptoDegraded());
      await reloadLibrary({ silent: true });
      if (cancelled) return;
      // Opt-in remembered key: flag it. Plaintext is decrypted on demand
      // (modal view, Test, Generate) and never held in memory otherwise.
      try {
        const stored = await loadApiKeyPayload();
        if (cancelled) return;
        if (stored) setRememberKey(true);
      } catch {
        /* no remembered key: stay manual */
      }
      if (!cancelled) setHistoryLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reloadLibrary]);

  /* ----- remembered key: persist the encrypted copy; never auto-delete.
     Deletion happens only via explicit uncheck (encrypted copy stays as the
     store of record when the working copy is dropped on modal close). ----- */
  useEffect(() => {
    const clean = normalizeApiKey(apiKey);
    if (!rememberKey || !clean) return;
    // Degraded (no AES): refuse the encrypted copy — the key stays tab-only.
    if (cryptoMode() !== "AES-GCM-256") return;
    let cancelled = false;
    void (async () => {
      try {
        // Persist the normalised value only: a sanitised key replaces any
        // mangled stored copy the next time it's saved.
        const payload = await encryptText(clean);
        if (!cancelled) await saveApiKeyPayload(payload);
      } catch {
        /* keep the in-memory key; persistence just skips a beat */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiKey, rememberKey]);

  /* ----- multi-tab: another tab mutated the library -> re-list + reload ----- */
  const lastFocusReload = useRef(0);
  useEffect(() => {
    const onRemote = () => {
      void reloadLibrary({ silent: true }).then((n) => {
        if (n >= 0) pushToast("info", "Library changed in another tab — reloaded");
      });
    };
    const unsubscribe = subscribeLibChanged(onRemote);
    const onFocus = () => {
      // Debounced silent refresh: catches mutations missed while unfocused
      // without hammering IDB on rapid focus flapping.
      const now = Date.now();
      if (now - lastFocusReload.current < 2000) return;
      lastFocusReload.current = now;
      void reloadLibrary({ silent: true });
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [reloadLibrary, pushToast]);

  /* ----- refs ----- */
  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const maxRefs = MODELS[modelId].maxRefs;
      if (maxRefs === 0) {
        pushToast("err", `${MODELS[modelId].label} is text-to-image only — it takes no references.`);
        return;
      }
      if (refs.length + list.length > maxRefs) {
        pushToast("err", `Limit is ${maxRefs} references. Remove some first.`);
        return;
      }
      const bad = list.filter((f) => !isAccepted(f));
      if (bad.length > 0) {
        pushToast("err", "Only PNG, JPG or WebP files.");
        return;
      }
      try {
        const urls = await Promise.all(list.map((f) => fileToDataUrl(f)));
        setRefs((r) => [...r, ...toRefItems(urls)].slice(0, maxRefs));
      } catch (e) {
        pushToast("err", e instanceof Error ? e.message : "Could not read images.");
      }
    },
    [refs.length, pushToast, modelId]
  );

  /* ----- paste images from clipboard straight into the composer tray (Studio tab only) ----- */
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (tab !== "studio") return; // References tab has its own paste handler for the library
      const files = e.clipboardData?.files;
      if (!files || files.length === 0) return; // text-only paste: stay out entirely
      const images = Array.from(files).filter((f) => f.type.startsWith("image/"));
      if (images.length === 0) return; // no image items: never preventDefault
      void addFiles(images);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [addFiles, tab]);

  const removeRef = (id: string) => setRefs((r) => r.filter((x) => x.id !== id));
  const moveRef = (id: string, dir: -1 | 1) =>
    setRefs((r) => {
      const i = r.findIndex((x) => x.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= r.length) return r;
      const copy = [...r];
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });

  const randomSeed = () => setSeedStr(String(Math.floor(Math.random() * 2147483647)));

  /** Model switch: snap unsupported shapes/tiers to the nearest supported ones; never touch the tray. */
  const switchModel = (next: ModelId) => {
    if (next === modelId) return;
    const nextCaps = MODELS[next];
    const norm = normalizeSelection(nextCaps, aspect, resolution, quality);
    setModelId(next);
    if (norm.aspect !== aspect) {
      setAspect(norm.aspect);
      pushToast("info", `Shape ${aspect} isn't supported by ${nextCaps.label} — using ${norm.aspect}.`);
    }
    if (norm.resolution !== resolution) {
      setResolution(norm.resolution);
      if (resolution !== "" && supportsResolution(nextCaps)) {
        pushToast("info", `Resolution ${resolution} isn't offered by ${nextCaps.label} — using ${norm.resolution}.`);
      }
    }
    if (norm.quality !== quality) setQuality(norm.quality);
    if (!nextCaps.seed && seedStr.trim() !== "") {
      setSeedStr("");
      pushToast("info", `${nextCaps.label} doesn't use seeds — seed cleared.`);
    }
    if (nextCaps.maxRefs === 0 && refs.length > 0) {
      pushToast("info", `${nextCaps.label} is text-to-image only — remove ${refs.length} reference(s) to generate.`);
    }
  };

  /* ----- key test ----- */
  const doTest = async () => {
    const key = await resolveKey();
    if (!key) {
      setKeyMsg({ text: "Paste your OpenRouter key first.", kind: "err" });
      return;
    }
    setTesting(true);
    setKeyMsg({ text: "", kind: "" });
    try {
      const info = await testKey(key);
      const label = info.label !== "" ? `key "${info.label}" accepted` : "key accepted";
      const limit = info.limitRemaining !== null ? ` (limit remaining: ${info.limitRemaining})` : "";
      setKeyMsg({ text: `Works — ${label}${limit}.`, kind: "ok" });
    } catch (e) {
      setKeyMsg({ text: e instanceof Error ? e.message : "Connection failed.", kind: "err" });
    } finally {
      setTesting(false);
    }
  };

  /* ----- generate: concurrent batches, controls stay idle ----- */
  const doGenerate = useCallback(async () => {
    // Duplicate-trigger suppression only (double-click, key repeat): a repeat
    // is a duplicate only when the payload is unchanged — a deliberate second
    // batch (new prompt, model, refs…) always goes through, however fast.
    const submitKey = JSON.stringify([
      prompt.trim(),
      modelId,
      aspect,
      resolution,
      quality,
      seedStr.trim(),
      countStr,
      refs.map((r) => r.id).join(","),
    ]);
    if (
      submitLock.current ||
      (Date.now() - lastSubmitAt.current < 400 && submitKey === lastSubmitKey.current)
    ) {
      return;
    }
    submitLock.current = true;
    lastSubmitAt.current = Date.now();
    lastSubmitKey.current = submitKey;
    // Preflight runs inline (error box); the background run never setErrors.
    const failPreflight = (msg: string) => {
      setError(msg);
      submitLock.current = false;
    };
    if (clearing) {
      submitLock.current = false;
      return;
    }
    const key = await resolveKey();
    if (!key) {
      failPreflight("Add your OpenRouter API key first (key button in the header).");
      return;
    }
    if (!prompt.trim()) {
      failPreflight("Describe the image first.");
      return;
    }
    // Degraded crypto: block BEFORE any POST — paid pixels that can't be
    // saved must never be requested.
    if (cryptoMode() !== "AES-GCM-256") {
      failPreflight("Encryption unavailable — generation is disabled. No request was sent.");
      return;
    }
    let seed: number | undefined;
    const genCaps = MODELS[modelId];
    if (genCaps.seed && seedStr.trim() !== "") {
      const n = Number(seedStr.trim());
      if (!Number.isInteger(n) || n < 0) {
        failPreflight("Seed must be a whole number (0 or above).");
        return;
      }
      seed = n;
    }
    // Snapshot everything the run needs: later picker edits must never leak
    // into a batch already in flight.
    const promptSnap = prompt.trim();
    const aspectSnap = aspect;
    const resolutionSnap = resolution;
    const qualitySnap = quality;
    const refsSnap = refs.map((r) => r.url);
    const params = {
      prompt: promptSnap,
      aspect_ratio: aspectSnap,
      resolution: resolutionSnap,
      refs: refsSnap,
      seed,
      quality: qualitySnap === "" ? undefined : qualitySnap,
      model: genCaps.requestId,
    };
    // Preflight: validate the exact body before any slot or POST so an
    // invalid request surfaces as an error and never hits the network.
    try {
      buildImageBody(genCaps, params);
    } catch (e) {
      failPreflight(e instanceof Error ? e.message : "Generation failed.");
      return;
    }
    if (runsRef.current.size >= MAX_ACTIVE_RUNS) {
      failPreflight(
        `Already running ${MAX_ACTIVE_RUNS} batches — wait for one to finish.`
      );
      return;
    }
    setError("");
    const count = clampCount(Number.parseInt(countStr, 10) || 1);
    // One slot per requested image. The placeholder and its result share one
    // card: saved images attach to a slot and merge in only after the reveal.
    // Slots append so a batch started during a previous reveal never drops
    // the earlier pending merges. epoch only moves in clearAll.
    const epoch = epochRef.current;
    const runId = uid();
    const startedAt = Date.now();
    const run: Run = { id: runId, controller: new AbortController(), count, startedAt, release: () => {} };
    // Cross-tab fence: hold the shared activity lock for the run's whole
    // life so another tab's Clear/backup waits instead of racing paid saves.
    run.release = await acquireActivity();
    runsRef.current.set(runId, run);
    setRunsVersion((v) => v + 1);
    setNow(startedAt);
    const batch: Slot[] = Array.from({ length: count }, () => {
      slotSeq.current += 1;
      return {
        key: Date.now() * 1000 + slotSeq.current,
        gen: null,
        revealing: false,
        epoch,
        runId,
        startedAt,
        done: false,
        label: [aspectSnap, supportsResolution(genCaps) ? resolutionSnap : "", qualitySnap, genCaps.short]
          .filter((s) => s !== "")
          .join(" · "),
      };
    });
    setSlots((prev) => [...prev, ...batch]);
    // Preflight is over and the batch is registered: release immediately,
    // BEFORE awaiting the run, so the next deliberate batch can start.
    submitLock.current = false;
    const ctrl = run.controller;
    try {
      // Fan out N parallel n=1 requests sharing this run's AbortController,
      // so one failure (or cancel) never kills the other slots — or other
      // runs. Single attempt each. Each result persists as soon as its own
      // request resolves.
      const saved: Generation[] = [];
      let generated = 0;
      let reqFailed = 0;
      let saveFailed = 0;
      let firstError = "";
      let succeeded = false;
      const noteError = (e: unknown) => {
        if (firstError) return;
        firstError =
          e instanceof DOMException && e.name === "AbortError"
            ? ""
            : e instanceof Error
              ? e.message
              : "Generation failed.";
      };
      const runOne = async (slotKey: number): Promise<void> => {
        let res: Awaited<ReturnType<typeof generateImage>>;
        try {
          res = await generateImage(key, params, ctrl.signal);
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") return;
          reqFailed += 1;
          noteError(e);
          return;
        }
        generated += 1;
        try {
          const fullUrl = b64ToDataUrl(res.b64, res.mediaType);
          let thumb = fullUrl;
          try {
            thumb = await makeThumb(fullUrl);
          } catch {
            thumb = fullUrl;
          }
          const [imageEnc, thumbEnc, refsEnc] = await Promise.all([
            encryptText(fullUrl),
            encryptText(thumb),
            Promise.all(refsSnap.map((url) => encryptText(url))),
          ]);
          const gen: Generation = {
            id: uid(),
            createdAt: Date.now(),
            prompt: promptSnap,
            aspectRatio: aspectSnap,
            resolution: supportsResolution(genCaps) ? resolutionSnap : undefined,
            quality: qualitySnap === "" ? undefined : qualitySnap,
            cost: res.cost,
            mediaType: res.mediaType,
            refCount: refsSnap.length,
            seed,
            imageUrl: fullUrl,
            thumbUrl: thumb,
            refUrls: refsSnap,
            model: genCaps.requestId,
          };
          await saveRecord({
            id: gen.id,
            createdAt: gen.createdAt,
            prompt: gen.prompt,
            aspectRatio: gen.aspectRatio,
            resolution: gen.resolution,
            quality: gen.quality,
            cost: gen.cost,
            mediaType: gen.mediaType,
            refCount: gen.refCount,
            seed: gen.seed,
            imageEnc,
            thumbEnc,
            refsEnc,
            model: gen.model,
          });
          // Hold the result on its slot: it merges into the library only after
          // the placeholder's exit + reveal sequence finishes in the same card.
          // Matched by slot key (not first-empty) so parallel saves never
          // swap results between cards. gen and done attach in ONE update —
          // done without gen would drop the card before the reveal.
          setSlots((prev) => {
            if (!prev.some((s) => s.key === slotKey)) return prev;
            return prev.map((s) => (s.key === slotKey ? { ...s, gen, done: true } : s));
          });
          saved.push(gen);
        } catch (e) {
          saveFailed += 1;
          if (!firstError) {
            firstError = e instanceof Error ? e.message : "Could not save image.";
          }
        }
      };
      await Promise.all(batch.map((s) => runOne(s.key)));
      const aborted = ctrl.signal.aborted;
      // NOTE: no setGenerations here — each saved image merges into the
      // library only after its own reveal sequence (see slotCleaned).
      // NOTE: no setError here — background outcomes toast; the inline box
      // is preflight-only.
      if (aborted) {
        // A run Cancel all owns reports through the single summary at
        // settle; a lone abort outside Cancel all still says so itself.
        if (!cancelSummary.current.has(runId)) {
          pushToast(
            "info",
            saved.length > 0 ? `Cancelled — saved ${saved.length} of ${count}.` : "Cancelled."
          );
        }
      } else if (saved.length === 0) {
        pushToast(
          "err",
          generated > 0
            ? `Generated ${generated} of ${count}, saved 0. ${firstError || "Generation failed."}`
            : firstError || "Generation failed."
        );
      } else if (saved.length < count) {
        pushToast(
          "err",
          `Generated ${generated} of ${count} · saved ${saved.length} · failed ${count - saved.length} (${reqFailed} request, ${saveFailed} save): ${firstError || "unknown error"}`
        );
      } else {
        const total = saved.reduce((s, g) => s + g.cost, 0);
        pushToast("ok", `Image ready — ${fmtCost(total)} this call.`);
        succeeded = true;
      }
      // Settle: mark this run's remaining slots done (their loaders exit),
      // drop the run, and — only when nothing runs anymore — fire deferred
      // work exactly once (pending reload, cancel summary, drawer close).
      setSlots((prev) => prev.map((s) => (s.runId === runId ? { ...s, done: true } : s)));
      runsRef.current.delete(runId);
      run.release();
      setRunsVersion((v) => v + 1);
      // Id-based Cancel-all accounting: this run leaves the set, and the
      // settle that drains it emits the one summary. No per-run note for
      // an owned id — even for a late settler.
      const massCancelled = cancelSummary.current.has(runId);
      cancelSummary.current.delete(runId);
      if (massCancelled && cancelSummary.current.size === 0) {
        pushToast("info", "Cancelled all running batches.");
      }
      if (runsRef.current.size === 0) {
        if (reloadPending.current) {
          reloadPending.current = false;
          void reloadLibrary({ silent: true });
        }
        if (
          succeeded &&
          window.matchMedia("(max-width: 900px)").matches &&
          document.body.dataset.tab === "studio" &&
          !submitLock.current
        ) {
          setDrawerOpen(false);
        }
      }
    } catch (e) {
      // Unreachable in practice (runOne swallows per-slot errors), but a
      // batch must never strand its slots or its run entry.
      setSlots((prev) => prev.map((s) => (s.runId === runId ? { ...s, done: true } : s)));
      runsRef.current.delete(runId);
      run.release();
      setRunsVersion((v) => v + 1);
      const massCancelled = cancelSummary.current.has(runId);
      cancelSummary.current.delete(runId);
      if (massCancelled && cancelSummary.current.size === 0) {
        pushToast("info", "Cancelled all running batches.");
      }
      pushToast("err", e instanceof Error ? e.message : "Generation failed.");
    }
  }, [clearing, resolveKey, prompt, aspect, resolution, quality, refs, seedStr, countStr, pushToast, modelId, reloadLibrary]);

  const generateRef = useRef(doGenerate);
  generateRef.current = doGenerate;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        if (e.repeat) return;
        // Paid action: only from inside the composer, matching the hint text.
        const t = e.target as HTMLElement | null;
        if (!t || typeof t.closest !== "function" || !t.closest(".composer")) return;
        e.preventDefault();
        generateRef.current();
      }
      if (e.key === "Escape") {
        // A dialog owns Escape while open (Dialog closes the topmost layer).
        if (hasOpenDialog()) return;
        setLightbox(null);
        setDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  /* ----- mobile drawer behaviour lives in useBottomSheet (see above) ----- */

  /* ----- delete confirmation: Dialog handles focus, trap, layered Esc ----- */

  /* ----- backup dialog: Dialog handles focus, trap, layered Esc ----- */

  /* ----- clear-all double confirm: Dialog keyed per step follows focus ----- */

  /* ----- cancel all: abort every batch; one summary when the set drains ----- */
  const cancelAllRuns = useCallback(() => {
    const ids = [...runsRef.current.keys()];
    if (ids.length === 0) return;
    for (const id of ids) cancelSummary.current.add(id);
    for (const run of runsRef.current.values()) run.controller.abort();
  }, []);

  /* ----- warn on tab close/reload while paid results may still be unsaved ----- */
  useEffect(() => {
    const onBefore = (e: BeforeUnloadEvent) => {
      if (runsRef.current.size > 0) e.preventDefault();
    };
    window.addEventListener("beforeunload", onBefore);
    return () => window.removeEventListener("beforeunload", onBefore);
  }, []);

  /* ----- elapsed ticker for the per-slot denoise captions ----- */
  useEffect(() => {
    if (runStats.count === 0) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [runStats.count]);

  /* Elapsed seconds for one slot's caption, from its own run start. */
  const slotElapsed = (startedAt: number) =>
    Math.max(0, Math.floor((now - startedAt) / 1000));

  /* ----- slot lifecycle: loader exit -> staggered reveal -> merge ----- */
  const slotCleaned = (key: number) => {
    const s = slots.find((x) => x.key === key);
    if (!s) return;
    if (!s.gen) {
      // Failed or cancelled: no result to reveal, drop the placeholder.
      setSlots((prev) => prev.filter((x) => x.key !== key));
      return;
    }
    const gen = s.gen;
    const epoch = s.epoch;
    setSlots((prev) => prev.map((x) => (x.key === key ? { ...x, revealing: true } : x)));
    // Merge once the staggered reveal (image -> prompt -> chips -> foot) finishes.
    window.setTimeout(() => {
      // A tombstoned record (deleted mid-reveal) or a cleared library must
      // never merge: drop the slot instead of resurrecting the card.
      if (epochRef.current !== epoch || deletedIdsRef.current.has(gen.id) ||
          !slotsRef.current.some((slot) => slot.key === key && slot.gen?.id === gen.id)) {
        setSlots((prev) => prev.filter((x) => x.key !== key));
        return;
      }
      // A focus/visibility reload may have already listed this record —
      // merge by id so the card never duplicates.
      bumpLibrarySeq();
      setGenerations((g) => (g.some((x) => x.id === gen.id) ? g : [gen, ...g]));
      broadcastLibChanged();
      setSlots((prev) => prev.filter((x) => x.key !== key));
    }, 1100);
  };

  const copyImage = useCallback(
    async (dataUrl: string) => {
      try {
        await copyImageDataUrl(dataUrl);
        pushToast("ok", "Image copied.");
      } catch {
        pushToast("err", "Copy failed in this browser.");
      }
    },
    [pushToast]
  );

  /* ----- library ops ----- */
  const delGen = async (id: string) => {
    // Tombstone first: a reveal merge or a stale reload landing after this
    // line must not resurrect the card.
    deletedIdsRef.current.add(id);
    bumpLibrarySeq();
    setGenerations((g) => g.filter((x) => x.id !== id));
    // A reveal in flight still holds this result on its slot: drop it now
    // so the card vanishes immediately instead of merging a ghost.
    setSlots((prev) => prev.filter((s) => s.gen?.id !== id));
    if (lightbox?.id === id) setLightbox(null);
    setViewer((v) => (v?.gen?.id === id ? null : v));
    try {
      await deleteRecord(id);
      broadcastLibChanged();
    } catch {
      // The row is still in IDB: lift the tombstone and reload so the card
      // comes back instead of hiding a record that was never deleted.
      deletedIdsRef.current.delete(id);
      pushToast("err", "Delete failed in storage.");
      await reloadLibrary({ silent: true });
    }
    // The opener (the card's Delete button) is gone: land on the gallery.
    galleryRef.current?.focus({ preventScroll: true });
  };

  const abortClear = () => {
    setClearStep(0);
    setClearText("");
  };

  /** Drop stored rows that no longer decrypt (key missing or corrupt). */
  const deleteUnreadable = async () => {
    const ids = unreadableIds;
    if (ids.length === 0) return;
    bumpLibrarySeq();
    try {
      for (const id of ids) {
        try {
          await deleteRecord(id);
        } catch {
          /* keep going; reload reconciles */
        }
      }
      await reloadLibrary({ silent: true });
      broadcastLibChanged();
      pushToast("ok", `Removed ${ids.length} unreadable item(s).`);
    } catch {
      pushToast("err", "Could not remove unreadable items.");
    }
  };

  const clearAll = async () => {
    // Unreadable-only libraries can still be wiped (clearRecords drops the
    // whole store); generations.length alone would disable that.
    if ((generations.length === 0 && unreadableIds.length === 0) || clearing) return;
    // Never wipe under a paid run: in-flight slots merge into the library on
    // reveal, and clearing would orphan paid results (epoch-guarded drops).
    if (runBusy) {
      pushToast("info", "Still generating — wait for the running batch(es) to finish.");
      return;
    }
    // Cross-tab fence: another tab may hold a live run even when this tab
    // is idle. Refuse instead of racing its paid saves.
      const res = await withExclusiveActivity(async () => {
        setClearing(true);
        bumpLibrarySeq();
        setGenerations([]);
      setLightbox(null);
      setViewer(null);
      // Drop any in-flight slots and invalidate their pending merges.
      epochRef.current += 1;
      setSlots([]);
      try {
        await clearRecords();
        // Confirm against storage before claiming empty: another tab may have
        // written concurrently. Reconcile instead of showing a stale empty.
        const remaining = await listRawRecords();
        if (remaining.length === 0) {
          pushToast("ok", "Library cleared.");
        } else {
          await reloadLibrary({ silent: true });
        }
        broadcastLibChanged();
      } catch {
        pushToast("err", "Clear failed in storage.");
        await reloadLibrary({ silent: true });
      } finally {
        setClearing(false);
        // The dialog opener is gone: land on the gallery.
        galleryRef.current?.focus({ preventScroll: true });
      }
    });
    if (!res.ok) {
      pushToast("info", "Another tab is generating — try again when it finishes.");
      return;
    }
    // A completed clear invalidates every tombstone and the merge clock, so
    // no stale reload can resurrect a wiped record.
    deletedIdsRef.current.clear();
    bumpLibrarySeq();
  };

  const retryGen = (g: Generation) => {
    // Inpaint records carry the wrapped provider prompt: restoring it into
    // the Studio composer would silently re-bill a different image. They
    // reopen in Inpaint instead (their Retry buttons stay hidden).
    if (g.inpaint) {
      pushToast("info", "Inpaint results reopen in Inpaint — retry is for Studio generations.");
      return;
    }
    setPrompt(g.prompt);
    const restoredCaps = modelFor(g.model);
    const norm = normalizeSelection(restoredCaps, g.aspectRatio, g.resolution ?? resolution, g.quality ?? "");
    setModelId(restoredCaps.id);
    setAspect(norm.aspect);
    setResolution(norm.resolution);
    setQuality(norm.quality);
    setSeedStr(g.seed !== undefined ? String(g.seed) : "");
    const restored = (g.refUrls ?? []).slice(0, restoredCaps.maxRefs);
    setRefs(toRefItems(restored));
    setLightbox(null);
    setViewer(null);
    if (restoredCaps.maxRefs === 0) {
      pushToast("info", "Settings restored (text-to-image only).");
    } else if (restored.length > 0) {
      pushToast("info", `Settings + ${restored.length} reference(s) restored.`);
    } else {
      pushToast("info", "Settings restored. Add references again if needed.");
    }
    if (window.matchMedia("(max-width: 900px)").matches) setDrawerOpen(true);
    requestAnimationFrame(() => {
      asideRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const openBackupExport = () => {
    // A local run's records are still landing: don't snapshot a half-written
    // library into a "complete" backup.
    if (runBusy) {
      pushToast("info", "Still generating — wait for the running batch(es) to finish.");
      return;
    }
    setBackupPass("");
    setBackupConfirm("");
    setBackupErr("");
    setBackupBusy(false);
    setBackupDialog({ mode: "export" });
  };

  const downloadBackupFile = (json: string) => {
    const blob = new Blob([json], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `imaginegenie-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  };

  const confirmBackupExport = async () => {
    if (backupBusy || backupPass.length < BACKUP_MIN_PASSPHRASE || backupPass !== backupConfirm) return;
    if (runBusy) {
      setBackupErr("Still generating — wait for the running batch(es) to finish.");
      return;
    }
    setBackupBusy(true);
    setBackupErr("");
    try {
      const json = await exportBackup(backupPass);
      downloadBackupFile(json);
      setBackupDialog(null);
      pushToast("ok", "Passphrase-protected backup downloaded. Keep the passphrase — it can't be recovered.", { sticky: true });
    } catch (e) {
      setBackupErr(e instanceof Error ? e.message : "Export failed.");
    } finally {
      setBackupBusy(false);
    }
  };

  const doImportFile = async (f: File) => {
    if (clearing) return;
    if (runBusy) {
      pushToast("info", "Still generating — wait for the running batch(es) to finish.");
      return;
    }
    try {
      const text = await f.text();
      let peek: { records: number; references: number; hasKeyWrap: boolean };
      try {
        peek = peekBackup(text);
      } catch {
        pushToast("err", "Import failed — not a valid backup.");
        return;
      }
      pushToast("info", `${generations.length} in library, ${peek.records + peek.references} in file.`);
      setBackupPass("");
      setBackupConfirm("");
      setBackupErr("");
      setBackupBusy(false);
      setBackupDialog({
        mode: "import",
        text,
        hasKeyWrap: peek.hasKeyWrap,
        inFile: peek.records + peek.references,
      });
    } catch {
      pushToast("err", "Import failed — not a valid backup.");
    }
  };

  const confirmBackupImport = async () => {
    if (!backupDialog || backupDialog.mode !== "import" || backupBusy) return;
    if (runBusy) {
      setBackupErr("Still generating — wait for the running batch(es) to finish.");
      return;
    }
    const { text, hasKeyWrap } = backupDialog;
    if (hasKeyWrap && backupPass.length < BACKUP_MIN_PASSPHRASE) return;
    setBackupBusy(true);
    setBackupErr("");
    try {
      // Cross-tab fence: another tab's live run owns the store right now.
      // Refuse (dialog stays open) instead of interleaving with paid saves.
      const res = await withExclusiveActivity(async () => {
        const n = await importBackup(text, backupPass);
        // Imported rows may reuse locally deleted ids. Lift tombstones before
        // reading the imported store, and invalidate older reloads.
        deletedIdsRef.current.clear();
        bumpLibrarySeq();
        await reloadLibrary({ silent: true });
        broadcastLibChanged();
        return n;
      });
      if (!res.ok) {
        setBackupErr("Another tab is generating — try again when it finishes.");
        pushToast("info", "Another tab is generating — try again when it finishes.");
        return;
      }
      const n = res.value;
      setBackupDialog(null);
      const extra = n.references > 0 ? ` (+${n.references} reference(s))` : "";
      const skipped = n.unreadable > 0 ? ` ${n.unreadable} item(s) couldn't be decrypted and were skipped.` : "";
      const legacy = n.legacy ? " Old backup: restores only where made." : "";
      pushToast("ok", `Imported ${n.records} generation(s)${extra}.${skipped}${legacy} Reloading…`);
    } catch (e) {
      setBackupErr(e instanceof Error ? e.message : "Import failed — not a valid backup.");
    } finally {
      setBackupBusy(false);
    }
  };

  const abortBackupDialog = () => {
    if (backupBusy) return;
    setBackupDialog(null);
  };

  function refsKb(urls: string[]): number {
    const b64len = urls.reduce((s, u) => s + dataUrlToB64(u).length, 0);
    return Math.round(((b64len * 3) / 4 / 1024) * 10) / 10;
  }

  const reuseRefs = (urls: string[]) => {
    if (urls.length === 0) return;
    const maxRefs = MODELS[modelId].maxRefs;
    if (maxRefs === 0) {
      pushToast("err", `${MODELS[modelId].label} is text-to-image only — it takes no references.`);
      return;
    }
    const room = maxRefs - refs.length;
    if (room <= 0) {
      pushToast("err", `Reference tray is full (${maxRefs}). Remove some first.`);
      return;
    }
    const add = urls.slice(0, room);
    setRefs((cur) => [...cur, ...toRefItems(add)].slice(0, maxRefs));
    if (add.length < urls.length) {
      pushToast("info", `Added ${add.length} of ${urls.length} — tray holds ${maxRefs}.`);
    } else if (add.length === 1) {
      pushToast("ok", "Reference loaded into composer.");
    } else {
      pushToast("ok", `${add.length} references loaded into composer.`);
    }
    setLightbox(null);
    setViewer(null);
    if (window.matchMedia("(max-width: 900px)").matches) setDrawerOpen(true);
    requestAnimationFrame(() => {
      asideRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  /** From the References tab: load into the composer and jump back to Studio. */
  const useReference = (imageUrl: string) => {
    goTo("studio");
    reuseRefs([imageUrl]);
  };

  /* ----- inpaint entry points (N5): lightbox + full-size viewer land here ----- */
  const [inpaintSource, setInpaintSource] = useState<InpaintSource | null>(null);
  const enterInpaint = (s: InpaintSource) => {
    deepRequestSeq.current += 1;
    setInpaintSource(s);
    setLightbox(null);
    setViewer(null);
    inpaintSrcKey.current = { kind: s.kind, id: s.id };
    goTo("inpaint");
  };
  /** InpaintTab reports source changes so the URL stays deep-linkable. */
  const onInpaintSourceChange = useCallback((s: { kind: string; id?: string } | null) => {
    inpaintSrcKey.current = s;
    if (s) deepRequestSeq.current += 1;
  }, []);
  /* ----- deep-link source (D18): resolve ?src= after the library loads, then
     feed it through the existing pendingSource path (discard confirm kept) ----- */
  const deepResolved = useRef<string | null>(null);
  useEffect(() => {
    if (deepSrc === null || historyLoading) return;
    const key = `${deepSrc.kind}:${deepSrc.id}`;
    if (deepResolved.current === key) return;
    deepResolved.current = key;
    const request = ++deepRequestSeq.current;
    if (deepSrc.kind === "generation") {
      const g = generations.find((x) => x.id === deepSrc.id);
      if (g) {
        setInpaintSource({
          url: g.imageUrl,
          kind: "generation",
          id: g.id,
          label: (g.inpaint?.instruction || g.prompt).slice(0, 60),
        });
      } else {
        pushToast("info", "That image isn't in the library anymore.");
        replaceUrl("/inpaint");
      }
      return;
    }
    void (async () => {
      try {
        const thumbs = await listReferenceThumbs();
        const url = await loadReferenceImage(deepSrc.id);
        if (deepRequestSeq.current !== request) return;
        setInpaintSource({
          url,
          kind: "reference",
          id: deepSrc.id,
          label: thumbs.find((t) => t.id === deepSrc.id)?.name || "Reference",
        });
      } catch {
        if (deepRequestSeq.current !== request) return;
        pushToast("info", "That image isn't in the library anymore.");
        replaceUrl("/inpaint");
      }
    })();
  }, [deepSrc, historyLoading, generations, pushToast]);
  /** Merge an inpaint result by id: a focus reload may already list it. */
  const handleInpaintSaved = useCallback((gen: Generation) => {
    bumpLibrarySeq();
    setGenerations((prev) => (prev.some((x) => x.id === gen.id) ? prev : [gen, ...prev]));
    broadcastLibChanged();
  }, [bumpLibrarySeq]);
  const openInStudio = (g: Generation) => {
    goTo("studio");
    // The tab-switch effect clears the lightbox on commit: open after it.
    requestAnimationFrame(() => setLightbox(g));
  };

  /* switching tabs tears down composer-scoped UI (dialogs portal to body, so
     the full-size viewer must close here; InpaintTab closes its own) */
  const previousTabRef = useRef(tab);
  useEffect(() => {
    if (previousTabRef.current === tab) return;
    previousTabRef.current = tab;
    setDrawerOpen(false);
    setLightbox(null);
    setViewer(null);
  }, [tab]);

  const filtered = useMemo(() => {    const q = search.trim().toLowerCase();
    return generations.filter((g) => {
      if (aspectFilter !== "all" && g.aspectRatio !== aspectFilter) return false;
      // Inpaint records store the wrapped provider prompt: search the
      // user's instruction instead of the wrapper boilerplate.
      if (
        q &&
        !(g.inpaint?.instruction ?? g.prompt).toLowerCase().includes(q) &&
        !modelFor(g.model).short.toLowerCase().includes(q)
      )
        return false;
      return true;
    });
  }, [generations, search, aspectFilter]);

  /** Slot results already visible in their own reveal card: a reload during
   *  the reveal lists them too, so hide those ids here — never twice. */
  const pendingGenIds = useMemo(
    () => new Set(slots.map((s) => s.gen?.id).filter((id): id is string => !!id)),
    [slots]
  );
  const visible = useMemo(
    () => filtered.filter((g) => !pendingGenIds.has(g.id)),
    [filtered, pendingGenIds]
  );

  const estPrice = imagePrice(caps, resolution, quality === "" ? undefined : quality);
  const countNum = clampCount(Number.parseInt(countStr, 10) || 1);
  /** Live seed validity (mirrors the generate-time check for AT). */
  const seedInvalid =
    seedStr.trim() !== "" &&
    (!Number.isInteger(Number(seedStr.trim())) || Number(seedStr.trim()) < 0);
  const estTotal = (estPrice + refs.length * refPrice(caps, resolution)) * countNum;
  const overRefCap = refs.length > caps.maxRefs;
  const moreAspects = useMemo(
    () => ASPECT_RATIOS.filter((a) => caps.aspects.includes(a) && !caps.mainAspects.includes(a)),
    [caps]
  );
  /* Studio loaders are always 1:1 — grid result thumbs are fixed squares
   * (.card .thumb aspect-ratio: 1) and the solo hero reuses the same square
   * frame, so mid-run shape changes never resize or restart the animation. */
  const slotDims = gridDims("1:1");

  /** One shared card per slot: loader first, then the staggered reveal of its
   *  own result. The slot merges into the library only after the reveal. */
  const slotCards = slots.map((s, i) =>
    s.gen && s.revealing ? (
      <GenCard
        key={`slot-${s.key}`}
        g={s.gen}
        index={generations.length + i + 1}
        reveal
        onOpen={setLightbox}
        onRetry={retryGen}
        onCopy={(url) => void copyImage(url)}
        onDownload={(gen) =>
          downloadDataUrl(gen.imageUrl, `imaginegenie-${gen.id.slice(0, 8)}.${extForMediaType(gen.mediaType)}`)
        }
        onDelete={setPendingDelete}
      />
    ) : (
      <div className="card pending-card" key={`slot-${s.key}`}>
        <DenoiseFrame
          seed={s.key}
          cols={slotDims.cols}
          rows={slotDims.rows}
          aspect="1 / 1"
          done={s.done}
          onClean={() => slotCleaned(s.key)}
        />
        <div className="body">
          <div className={s.done ? "gen-caption fading" : "gen-caption"}>
            <span className="gen-status">Generating · {slotElapsed(s.startedAt)}s</span>
            <span className="gen-meta">{s.label}</span>
          </div>
        </div>
      </div>
    )
  );

  return (
    <div>
      <a
        href={tab === "studio" ? "#gallery" : tab === "refs" ? "#ref-library" : "#inpaint-main"}
        className="skip-link"
      >
        {tab === "studio" ? "Skip to gallery" : tab === "refs" ? "Skip to references" : "Skip to inpaint"}
      </a>
      {/* header */}
      <header className="header">
        <h1 className="visually-hidden">ImagineGenie — AI image studio</h1>
        <div className="header-inner">
          <button
            ref={navToggleRef}
            type="button"
            className="nav-toggle"
            aria-expanded={navOpen}
            aria-controls="side-drawer"
            aria-label={navOpen ? "Close sections menu" : "Open sections menu"}
            onClick={() => setNavOpen((o) => !o)}
          >
            <span className="bars" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
          </button>
          <div className="logo">
            <img
              className="logo-img"
              src={logoUrl}
              alt=""
              width={36}
              height={36}
            />
            <div>
              <div className="brand-name">
                Imagine<span className="genie">Genie</span>
              </div>
              <div className="brand-sub">AI image studio</div>
            </div>
          </div>
          <div className="header-actions">
            <button
              type="button"
              className={apiKey.trim() || rememberKey ? "key-btn" : "key-btn not-set"}
              onClick={() => {
                openKeyModal();
              }}
              title={!apiKey.trim() && !rememberKey ? "Add your OpenRouter API key" : keyMsg.kind === "err" ? "API key rejected — check key" : "API key connected — manage key"}
              aria-haspopup="dialog"
            >
              <KeyIcon size={15} />
              <span className="visually-hidden">OpenRouter API key: </span>
              <span className="key-mask" aria-hidden="true">{apiKey.trim() ? maskKey(apiKey.trim()) : rememberKey ? "••••••" : "no key"}</span>
              <span className="key-state">{!apiKey.trim() && !rememberKey ? "Not set" : keyMsg.kind === "err" ? "Check key" : "Connected"}</span>
            </button>
            <button
              type="button"
              className="theme-btn"
              aria-label={themeLabel}
              title={themeLabel}
              onClick={() => cycleThemePref()}
            >
              <ThemeGlyph size={17} />
            </button>
          </div>
        </div>
      </header>
      {degraded !== "" && (
        <div className="degraded-banner" role="alert">
          <AlertIcon size={15} />
          <span>
            Encryption unavailable: {degraded} — new images, backups and key storage are disabled
            until crypto recovers (reload the page).
          </span>
        </div>
      )}

      {/* side drawer: section switching */}
      <div
        className={navOpen ? "nav-scrim show" : "nav-scrim"}
        onClick={() => setNavOpen(false)}
        aria-hidden="true"
      />
      <nav
        ref={navRef}
        id="side-drawer"
        className={navOpen ? "drawer open" : "drawer"}
        aria-label="Sections"
        aria-hidden={!navOpen}
        tabIndex={-1}
      >
        <div className="drawer-head">
          <span className="drawer-brand" aria-hidden="true">
            Imagine<span className="genie">Genie</span>
          </span>
          <button
            type="button"
            className="icon-btn"
            aria-label="Close sections menu"
            onClick={() => setNavOpen(false)}
            tabIndex={navOpen ? 0 : -1}
          >
            <CloseIcon size={15} />
          </button>
        </div>
        <p className="drawer-kicker" aria-hidden="true">
          Sections
        </p>
        {TABS.map((t) => (
          <a
            key={t.id}
            href={t.id === "inpaint" ? `/inpaint${inpaintSrcParam(inpaintSrcKey.current)}` : TAB_PATHS[t.id]}
            className="drawer-item"
            aria-current={tab === t.id ? "page" : undefined}
            onClick={(e) => {
              // Plain left click navigates client-side; modified/middle
              // clicks fall through so open-in-new-tab and copy-link work.
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              goTo(t.id);
            }}
            tabIndex={navOpen ? 0 : -1}
          >
            <t.Icon size={16} />
            <span>{t.label}</span>
            {t.id === "refs" && referenceCount > 0 && (
              <span className="tab-count">{referenceCount}</span>
            )}
          </a>
        ))}
        {/* <=460px only: the header theme-btn is hidden there (keeps the wrapped
            header at its pre-theme layout). Same control, same cycle. */}
        <div className="drawer-theme">
          <button
            type="button"
            className="drawer-theme-btn"
            aria-label={themeLabel}
            onClick={() => cycleThemePref()}
            tabIndex={navOpen ? 0 : -1}
          >
            <ThemeGlyph size={16} />
            <span>{`Theme: ${THEME_NAME[themePref]}`}</span>
          </button>
        </div>
      </nav>

      {tab === "studio" && (
        <div className="shell">
          {/* composer */}
          <aside
            ref={asideRef}
            className={drawerOpen ? "panel composer open" : "panel composer"}
            aria-label="Image composer"
          >
            {/* dialog semantics live on this neutral wrapper (display:contents,
                so flex layout is unchanged): aside cannot carry role=dialog,
                and the same node must never remount between sheet states. */}
            <div
              className="sheet-dialog"
              {...(drawerOpen
                ? { role: "dialog", "aria-modal": true, "aria-label": "Image composer" }
                : {})}
            >
            {/* mobile sheet grab handle */}
            <div className="sheet-grab" {...composerGrabProps}>
              <span className="grab-handle" aria-hidden="true" />
              <span className="grab-row">
                <span className="grab-label">
                  <SparkIcon size={15} /> New image
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="Close panel"
                  onClick={() => setDrawerOpen(false)}
                >
                  <CloseIcon size={15} />
                </button>
              </span>
            </div>
            <div className="composer-top" ref={composerTopRef}>
            <div className="composer-head">
            <h2 className="composer-title">
              New <span className="title-serif">image</span>
            </h2>
            </div>

            <div className="field">
              <div className="field-label">
                <span>Model</span>
              </div>
              <SelectMenu
                label="Model"
                className="select-menu model-select"
                value={modelId}
                options={(Object.values(MODELS) as ModelCaps[]).map((m) => ({
                  value: m.id,
                  label: m.label,
                }))}
                onChange={(v) => switchModel(v as ModelId)}
                describedBy="model-blurb model-source"
              />
              <p className="model-blurb" id="model-blurb">{caps.bestFor}</p>
              <p className="model-source" id="model-source">Best-for notes: OpenRouter + provider docs + community tests (ImagineArt, Voyager, TrezaLabs, FontVibe; Dec 2026).</p>
            </div>

            <div className="field">
              <div className="field-label">
                <span>Prompt</span>
                <span className="count">
                  {prompt.length}/{MAX_PROMPT}
                </span>
              </div>
              <textarea
                ref={promptRef}
                className="prompt"
                aria-label="Prompt"
                aria-required="true"
                aria-describedby={error ? "gen-error" : undefined}
                placeholder="A cozy cabin in a snowy forest at dusk, warm windows, illustration…"
                value={prompt}
                maxLength={MAX_PROMPT}
                onChange={(e) => {
                  setPrompt(e.target.value);
                  setPromptSelection({ start: e.target.selectionStart, end: e.target.selectionEnd });
                }}
                onSelect={(e) => setPromptSelection({ start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd })}
              />
            </div>

            <div className="field">
              <div className="field-label">
                <span id="shape-label">Shape</span>
                <span className="count">{aspect}</span>
              </div>
              <div className="shape-grid" role="group" aria-labelledby="shape-label">
                {caps.mainAspects.map((a) => {
                  const sel = aspect === a;
                  const box = shapeBox(a);
                  return (
                    <button
                      key={a}
                      type="button"
                      className="shape-btn"
                      aria-pressed={sel}
                      aria-label={`Aspect ratio ${a}`}
                      onClick={() => setAspect(a)}
                    >
                      <span
                        aria-hidden="true"
                        className="box"
                        style={{
                          width: box.w,
                          height: box.h,
                          border: `1.5px ${box.dashed ? "dashed" : "solid"} ${sel ? "var(--accent)" : "var(--box-idle)"}`,
                          background: sel ? "var(--teal-soft)" : "transparent",
                        }}
                      />
                      <span className="lbl">{a}</span>
                    </button>
                  );
                })}
              </div>
              {showMoreShapes && (
                <div className="shape-more">
                  {moreAspects.map((a) => (
                    <button
                      key={a}
                      type="button"
                      className={aspect === a ? "chip active" : "chip"}
                      aria-pressed={aspect === a}
                      onClick={() => setAspect(a)}
                    >
                      {a}
                    </button>
                  ))}
                </div>
              )}
              {moreAspects.length > 0 && (
                <button
                  type="button"
                  className="shape-toggle"
                  onClick={() => setShowMoreShapes((s) => !s)}
                >
                  {showMoreShapes ? "Fewer shapes" : `More shapes (${moreAspects.length})`}
                </button>
              )}
            </div>

            <div className="field">
              <div className="field-label">
                <span id="res-label">{supportsResolution(caps) ? "Resolution" : "Price"}</span>
              </div>
              {supportsResolution(caps) ? (
                <div
                  className={`seg seg-res${caps.tiers.length > 3 ? " seg-many" : caps.tiers.length === 3 ? " seg-3" : ""}`}
                  role="group"
                  aria-labelledby="res-label"
                >
                  {caps.tiers.filter((t) => t.send).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={resolution === t.id ? "active" : ""}
                      aria-pressed={resolution === t.id}
                      onClick={() => setResolution(t.id)}
                    >
                      {t.id} <small>{fmtCost(imagePrice(caps, t.id, quality === "" ? undefined : quality))}</small>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="price-hint" role="note">
                  Flat <b>{fmtCost(imagePrice(caps, ""))}</b> / image · text-to-image only
                </div>
              )}
              <div className="price-hint">
                Estimate: <b>{fmtCost(estTotal)}</b> with {refs.length} ref(s)
              </div>
            </div>

            {caps.quality && (
              <div className="field">
                <div className="field-label">
                  <span id="quality-label">Quality</span>
                </div>
                <div className="seg" role="group" aria-labelledby="quality-label">
                  {caps.quality.map((q) => (
                    <button
                      key={q}
                      type="button"
                      className={quality === q ? "active" : ""}
                      aria-pressed={quality === q}
                      onClick={() => setQuality(q)}
                    >
                      {q === "low" ? "Low" : "High"} <small>{fmtCost(imagePrice(caps, resolution, q))}</small>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="row2">
              <div className="field">
                <div className="field-label">
                  <span id="count-label">Count</span>
                </div>
                <div className="stepper" role="group" aria-labelledby="count-label">
                  <button
                    type="button"
                    aria-label="Fewer images"
                    disabled={countNum <= 1 || clearing}
                    onClick={() => setCountStr(String(clampCount(countNum - 1)))}
                  >
                    −
                  </button>
                  <span className="val" aria-live="polite">
                    {countNum}
                  </span>
                  <button
                    type="button"
                    aria-label="More images"
                    disabled={countNum >= MAX_COUNT || clearing}
                    onClick={() => setCountStr(String(clampCount(countNum + 1)))}
                  >
                    +
                  </button>
                </div>
              </div>
              <div className="field">
                <div className="field-label">
                  <label htmlFor="seed">
                    Seed <span className="opt">{caps.seed ? "optional" : "not supported"}</span>
                  </label>
                </div>
                <div className="seed-row">
                  <input
                    id="seed"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    aria-label="Seed (optional)"
                    aria-invalid={seedInvalid || undefined}
                    aria-describedby={error ? "gen-error" : undefined}
                    placeholder="Random"
                    value={seedStr}
                    disabled={!caps.seed}
                    title={caps.seed ? undefined : `${caps.label} doesn't use seeds`}
                    onChange={(e) => setSeedStr(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-small"
                    title={caps.seed ? "Random seed" : `${caps.label} doesn't use seeds`}
                    aria-label="Random seed"
                    disabled={!caps.seed}
                    onClick={randomSeed}
                  >
                    <DiceIcon size={15} />
                  </button>
                </div>
              </div>
            </div>

            <div className="field">
              <div className="field-label">
                <span>References</span>
                <span className="count">
                  {overRefCap
                    ? `${refs.length} / ${caps.maxRefs} · remove ${refs.length - caps.maxRefs}`
                    : caps.maxRefs === 0
                      ? "text-to-image only"
                      : caps.minRefs > 0
                        ? `${refs.length} / ${caps.maxRefs} · min ${caps.minRefs} · $${refPrice(caps, resolution).toFixed(3)} each`
                        : refPrice(caps, resolution) > 0
                          ? `${refs.length} / ${caps.maxRefs} · $${refPrice(caps, resolution).toFixed(3)} each`
                          : `${refs.length} / ${caps.maxRefs} · included`}
                </span>
              </div>
              {caps.maxRefs === 0 ? (
                <p className="ref-none">{caps.label} is text-to-image only — it takes no references.</p>
              ) : (
                <>
              <button
                type="button"
                className={dragOver ? "dropzone over" : "dropzone"}
                onClick={() => fileInput.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  void addFiles(e.dataTransfer.files);
                }}
              >
                <span className="dz-ico" aria-hidden="true">
                  <UploadIcon size={16} />
                </span>
                <span>
                  <span className="dz-title">Drop, browse or paste images</span>
                  <span className="dz-sub">PNG, JPG or WebP · resized to 2048px max</span>
                </span>
              </button>
              <input
                ref={fileInput}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files) void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <div
                className="ref-slots"
                aria-hidden="true"
                style={{ gridTemplateColumns: `repeat(${Math.max(caps.maxRefs, refs.length, 1)}, minmax(0,1fr))` }}
              >
                {Array.from({ length: Math.max(caps.maxRefs, refs.length) }).map((_, i) => (
                  <span key={i} className={i < refs.length ? "full" : undefined} />
                ))}
              </div>
              <div>
                <button
                  type="button"
                  className="lib-link"
                  onClick={() => goTo("refs")}
                >
                  <GalleryIcon size={14} /> Open reference library
                  {referenceCount > 0 && <span className="tab-count">{referenceCount}</span>}
                </button>
              </div>
                </>
              )}
              {refs.length > 0 && (
                <div className="ref-grid">
                  {refs.map((r, i) => (
                    <div className="ref-thumb" key={r.id}>
                      <img src={r.url} alt={`Reference ${i + 1}`} />
                      <span className="idx">#{i + 1}</span>
                      <button
                        type="button"
                        className="rm"
                        title="Remove"
                        aria-label={`Remove reference ${i + 1}`}
                        onClick={() => removeRef(r.id)}
                      >
                        <CloseIcon size={11} />
                      </button>
                      <span className="mv">
                        <button
                          type="button"
                          title="Move left"
                          aria-label="Move reference left"
                          onClick={() => moveRef(r.id, -1)}
                        >
                          <ChevronLeftIcon size={12} />
                        </button>
                        <button
                          type="button"
                          title="Move right"
                          aria-label="Move reference right"
                          onClick={() => moveRef(r.id, 1)}
                        >
                          <ChevronRightIcon size={12} />
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            </div>
            <div className="gen-foot">
            <div className="gen-est">
              <span className="lbl">Estimate</span>
              <span className="val">
                {countNum} × {supportsResolution(caps) ? `${resolution} ${fmtCost(estPrice)}` : `flat ${fmtCost(estPrice)}`} + {refs.length} refs ={" "}
                {fmtCost(estTotal)}
              </span>
            </div>
            <button
              type="button"
              className="gen-btn"
              disabled={clearing || degraded !== ""}
              title={degraded !== "" ? "Disabled: encryption unavailable" : undefined}
              onClick={() => void doGenerate()}
            >
              <SparkIcon size={18} /> Generate · {fmtCost(estTotal)}
            </button>
            {runStats.count > 0 && (
              <div className="run-status" role="status">
                <span>
                  {runStats.count} batch{runStats.count === 1 ? "" : "es"} · {runStats.images}{" "}
                  image{runStats.images === 1 ? "" : "s"} running
                </span>
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  onClick={cancelAllRuns}
                >
                  <CloseIcon size={13} /> Cancel all
                </button>
              </div>
            )}
            {error && (
              <div className="error-box" role="alert" id="gen-error">
                {error}
              </div>
            )}
            <span className="kbd-hint">
              <kbd>Ctrl</kbd> + <kbd>Enter</kbd> from the prompt
            </span>
            </div>
            </div>
          </aside>

          <main className="main-col">
            {/* metrics */}
            <section className="metrics" aria-label="Session metrics">
              <div
                className="metric main"
                role="group"
                aria-label={`${totals.images} images in encrypted library`}
              >
                <span className="kicker">IMAGES</span>
                <div className="row-between">
                  <span className="big">{totals.images}</span>
                  <span className="enc">
                    <LockIcon size={14} /> in encrypted Library
                  </span>
                </div>
              </div>
              <div className="metric side">
                <span className="kicker">SESSION SPEND</span>
                <span>
                  <span className="mid">{fmtCost(totals.spend)}</span>
                  <span className="sub">sum of usage.cost</span>
                </span>
              </div>
              <div className="metric side">
                <span className="kicker">REFS USED</span>
                <span>
                  <span className="mid">{totals.refs}</span>
                  <span className="sub">provider input-image fees</span>
                </span>
              </div>
            </section>

            {/* gallery */}
          <section id="gallery" ref={galleryRef} tabIndex={-1} className="panel gallery" aria-label="Gallery">
            <div className="gallery-bar">
              <div className="search">
                <span className="icon">
                  <SearchIcon size={16} />
                </span>
                <input
                  type="text"
                  aria-label="Search prompts"
                  placeholder="Search prompts"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <SelectMenu
                label="Filter by shape"
                className="select-menu aspect-select"
                value={aspectFilter}
                options={[
                  { value: "all", label: "All shapes" },
                  ...ASPECT_RATIOS.map((a) => ({ value: a, label: a })),
                ]}
                onChange={setAspectFilter}
              />
              <div className="menu-wrap" ref={libMenuRef}>
                <button
                  ref={libMenuButtonRef}
                  type="button"
                  className="btn btn-small"
                  aria-expanded={libMenuOpen}
                  aria-controls={libMenuOpen ? "lib-menu" : undefined}
                  aria-haspopup="true"
                  onClick={() => setLibMenuOpen((o) => !o)}
                >
                  Library
                  <svg className="btn-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
                </button>
                {libMenuOpen && (
                  <div
                    id="lib-menu"
                    ref={menuListRef}
                    className="menu-pop"
                    role="group"
                    aria-label="Library actions"
                    onKeyDown={onMenuKey}
                  >
                    <button
                      type="button"
                      disabled={runBusy}
                      title={runBusy ? "Wait for running batches to finish" : undefined}
                      onClick={() => {
                        setLibMenuOpen(false);
                        openBackupExport();
                      }}
                    >
                      <DownloadIcon size={15} /> Back up library
                    </button>
                    <button
                      type="button"
                      disabled={runBusy}
                      title={runBusy ? "Wait for running batches to finish" : undefined}
                      onClick={() => {
                        setLibMenuOpen(false);
                        // The native picker opens no dialog: if it is
                        // cancelled, focus must still land on the trigger.
                        libMenuButtonRef.current?.focus({ preventScroll: true });
                        importInput.current?.click();
                      }}
                    >
                      <UploadIcon size={15} /> Restore from backup
                    </button>
                    <span className="sep" aria-hidden="true" />
                      <button
                        type="button"
                        className="danger"
                        disabled={(generations.length === 0 && unreadableIds.length === 0) || clearing || runBusy}
                        title={runBusy ? "Wait for running batches to finish" : undefined}
                        onClick={() => {
                          setLibMenuOpen(false);
                          setClearText("");
                          setClearStep(1);
                        }}
                      >
                        <DeleteIcon size={15} /> Clear library
                      </button>
                  </div>
                )}
              </div>
            </div>
            <input
              ref={importInput}
              type="file"
              accept="application/json"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void doImportFile(f);
                e.target.value = "";
              }}
            />

            {!historyLoading && unreadableIds.length > 0 && (
              <div className="unreadable-bar" role="alert">
                <span>
                  {unreadableIds.length} item{unreadableIds.length === 1 ? "" : "s"} can&apos;t be
                  decrypted (key missing).
                </span>
                <button
                  type="button"
                  className="btn btn-small btn-danger"
                  onClick={() => void deleteUnreadable()}
                >
                  <DeleteIcon size={14} /> Delete them
                </button>
              </div>
            )}

            {historyLoading ? (
              <div className="grid">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <div className="skel" key={i}>
                    <div className="ph" />
                    <div className="ln" />
                  </div>
                ))}
              </div>
            ) : slots.length > 0 && generations.length === 0 && slots.length === 1 ? (
              <div className="panel gallery-hero" key={`hero-${slots[0].key}`}>
                {slots[0].gen && slots[0].revealing ? (
                  <div className="reveal hero-stage">
                    <img
                      className="r-img hero-img"
                      src={slots[0].gen.thumbUrl}
                      alt={slots[0].gen.prompt.slice(0, 80) || "Generated image"}
                    />
                      <div className="gen-caption" style={{ marginTop: 12 }}>
                        <span className="gen-meta r-prompt">{slots[0].gen.prompt}</span>
                        <span className="gen-meta r-meta">
                          {[slots[0].gen.aspectRatio, slots[0].gen.resolution, slots[0].gen.quality]
                            .filter((s): s is string => !!s)
                            .join(" · ")}
                        </span>
                      </div>
                  </div>
                ) : (
                  <>
                    <DenoiseFrame
                      seed={slots[0].key}
                      cols={slotDims.cols}
                      rows={slotDims.rows}
                      aspect="1 / 1"
                      done={slots[0].done}
                      onClean={() => slotCleaned(slots[0].key)}
                    />
                    <div className={slots[0].done ? "gen-caption fading" : "gen-caption"}>
                      <span className="gen-status">Generating · {slotElapsed(slots[0].startedAt)}s</span>
                      <span className="gen-meta">{slots[0].label}</span>
                    </div>
                  </>
                )}
              </div>
            ) : filtered.length === 0 && slots.length === 0 ? (
              <div className="empty">
                <img className="hero-logo" src={logoUrl} alt="" aria-hidden="true" />
                <h2 className="empty-title">
                  {generations.length === 0 ? (
                    <>Your <span className="accent">lamp</span> is ready</>
                  ) : (
                    "Nothing matches"
                  )}
                </h2>
                <p>
                  {generations.length === 0
                    ? "Write a prompt, pick a shape and press Generate. Your image appears here."
                    : "Try a different search or shape filter."}
                </p>
              </div>
            ) : (
              <div className="grid">
                {slotCards}
                {visible.map((g, i) => (
                  <GenCard
                    key={g.id}
                    g={g}
                    index={slots.length + i + 1}
                    onOpen={setLightbox}
                    onRetry={retryGen}
                    onCopy={(url) => void copyImage(url)}
                  onDownload={(gen) =>
                    downloadDataUrl(gen.imageUrl, `imaginegenie-${gen.id.slice(0, 8)}.${extForMediaType(gen.mediaType)}`)
                  }
                    onDelete={setPendingDelete}
                  />
                ))}
              </div>
            )}
          </section>

          <footer className="footer">
            <LockIcon size={14} />
            <span>
              Images are encrypted with <code>{alg}</code> in IndexedDB, stay in this browser
              and are never written to disk. Totals reset each session.
            </span>
          </footer>
        </main>
      </div>
      )}

      {/* references */}
      {tab === "refs" && (
        <div className="shell">
        <main className="main-col">
          <h2 className="visually-hidden">References</h2>
          <ReferencesTab
            onUseReference={useReference}
            onViewImage={(url) => setViewer({ url, gen: null })}
            pushToast={pushToast}
            onCountChange={setReferenceCount}
          />
          <footer className="footer">
            <span>
              References encrypted with <code>{alg}</code> in IndexedDB · never written to disk
            </span>
          </footer>
        </main>
        </div>
      )}

      {/* inpaint: mounted once, kept hidden when inactive (D10) */}
      {inpaintSeen && (
        <InpaintTab
          hidden={tab !== "inpaint"}
          generations={generations}
          resolveKey={resolveKey}
          pushToast={pushToast}
          degraded={degraded}
          onSaved={handleInpaintSaved}
          onOpenInStudio={openInStudio}
          pendingSource={inpaintSource}
          hasDeepLink={deepSrc !== null}
          onConsumeSource={() => setInpaintSource(null)}
          onSourceChange={onInpaintSourceChange}
          onBusyChange={setInpaintBusy}
        />
      )}

      {/* mobile drawer chrome */}
      {tab === "studio" && (
        <>
          <button
            ref={peekRef}
            type="button"
            className={drawerOpen ? "peek-bar peek-hidden" : "peek-bar"}
            aria-hidden={drawerOpen}
            tabIndex={drawerOpen ? -1 : 0}
            onClick={() => setDrawerOpen(true)}
          >
            <SparkIcon size={16} /> New image · tap to expand
          </button>
          {drawerOpen && (
            <div
              className="sheet-backdrop"
              aria-hidden="true"
              onClick={() => setDrawerOpen(false)}
            />
          )}
        </>
      )}

      {/* lightbox */}
      {lightbox && (
        <Dialog
          label="Generation details"
          onClose={() => setLightbox(null)}
          overlayClassName="overlay"
          panelClassName="lightbox"
        >
            <div className="lb-mobile-head" aria-hidden="true" {...lbHeadSwipe}>
              <span className="grab-handle" />
              <span className="lb-mobile-title">Generation</span>
            </div>
            <div className="lb-body" ref={lbBodyRef} {...lbBodySwipe}>
            <button
              type="button"
              className="lb-full-btn"
              title="View full size"
              aria-label="View generated image full size"
              onClick={() => setViewer({ url: lightbox.imageUrl, gen: lightbox })}
            >
              <img
                className="full"
                src={lightbox.imageUrl}
                alt={lightbox.prompt.slice(0, 120) || "Generated image"}
              />
            </button>
            <div className="lb-side">
              <h3>Generation</h3>
              {lightbox.inpaint ? (
                <>
                  <div className="lb-prompt">{lightbox.inpaint.instruction}</div>
                  <div className="meta" style={{ margin: "8px 0 0" }}>
                    <span className="tag hl">Inpaint</span>
                  </div>
                  <details className="lb-sent">
                    <summary>Prompt sent</summary>
                    <div className="lb-prompt">{lightbox.prompt}</div>
                  </details>
                </>
              ) : (
                <div className="lb-prompt">{lightbox.prompt}</div>
              )}
              <div className="lb-grid">
                <div className="lb-stat">
                  <small>Cost</small>
                  <b>{fmtCost(lightbox.cost)}</b>
                </div>
                <div className="lb-stat">
                  <small>Created</small>
                  <b>{fmtTime(lightbox.createdAt)}</b>
                </div>
                <div className="lb-stat">
                  <small>Aspect</small>
                  <b>{lightbox.aspectRatio}</b>
                </div>
                {lightbox.resolution && (
                  <div className="lb-stat">
                    <small>Resolution</small>
                    <b>{lightbox.resolution}</b>
                  </div>
                )}
                {lightbox.quality && (
                  <div className="lb-stat">
                    <small>Quality</small>
                    <b>{lightbox.quality}</b>
                  </div>
                )}
                <div className="lb-stat">
                  <small>Type</small>
                  <b>{lightbox.mediaType}</b>
                </div>
                <div className="lb-stat">
                  <small>Model</small>
                  <b>{modelFor(lightbox.model).label}</b>
                </div>
                <div className="lb-stat">
                  <small>References</small>
                  <b>{lightbox.refCount}</b>
                </div>
              </div>
              <div className="lb-refs">
                <div className="field-label">
                  <span>References</span>
                  <span className="count">
                    {lightbox.refUrls.length} · ~{refsKb(lightbox.refUrls)} KB stored
                  </span>
                </div>
                {lightbox.refUrls.length === 0 ? (
                  <div className="lb-refs-empty">No reference images were used.</div>
                ) : (
                  <>
                    <div className="ref-strip">
                      {lightbox.refUrls.map((u, i) => (
                        <div className="ref-cell" key={`lbref-${u.length}-${u.slice(22, 46)}`}>
                          <button
                            type="button"
                            className="ref-cell-img"
                            title="View full size"
                            aria-label={`View reference ${i + 1} full size`}
                            onClick={() => setViewer({ url: u, gen: null })}
                          >
                            <img src={u} alt={`Reference ${i + 1}`} loading="lazy" />
                          </button>
                          <span className="ref-cell-actions">
                            <button
                              type="button"
                              className="icon-btn"
                              title="Copy reference image"
                              aria-label={`Copy reference ${i + 1}`}
                              onClick={() => void copyImage(u)}
                            >
                              <CopyIcon size={13} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="View full size"
                              aria-label={`View reference ${i + 1} full size`}
                              onClick={() => setViewer({ url: u, gen: null })}
                            >
                              <EyeIcon size={13} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="Load into composer"
                              aria-label={`Load reference ${i + 1} into composer`}
                              onClick={() => reuseRefs([u])}
                            >
                              <UploadIcon size={13} />
                            </button>
                          </span>
                        </div>
                      ))}
                    </div>
                    <div className="lb-actions">
                      <button
                        type="button"
                        className="btn btn-small"
                        onClick={() => reuseRefs(lightbox.refUrls)}
                      >
                        <UploadIcon size={14} /> Reuse all
                      </button>
                    </div>
                  </>
                )}
              </div>
              <div className="lb-actions">
                    <button
                      type="button"
                      className="btn btn-small"
                      onClick={() => {
                        void navigator.clipboard
                          // Inpaint stores the wrapped provider prompt: copy
                          // the user's instruction instead.
                          ?.writeText(lightbox.inpaint?.instruction ?? lightbox.prompt)
                          .then(() => pushToast("ok", "Prompt copied."))
                          .catch(() => pushToast("err", "Copy failed."));
                      }}
                    >
                      <CopyIcon size={14} /> Copy prompt
                    </button>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => void copyImage(lightbox.imageUrl)}
                >
                  <CopyIcon size={14} /> Copy image
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  title={`Download ${extForMediaType(lightbox.mediaType).toUpperCase()}`}
                  onClick={() =>
                    downloadDataUrl(lightbox.imageUrl, `imaginegenie-${lightbox.id.slice(0, 8)}.${extForMediaType(lightbox.mediaType)}`)
                  }
                >
                  <DownloadIcon size={14} /> {extForMediaType(lightbox.mediaType).toUpperCase()}
                </button>
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() =>
                    enterInpaint({
                      url: lightbox.imageUrl,
                      kind: "generation",
                      id: lightbox.id,
                      label: (lightbox.inpaint?.instruction || lightbox.prompt).slice(0, 60),
                    })
                  }
                >
                  <BrushIcon size={14} /> Inpaint
                </button>
                {/* No Retry for inpaint results: they reopen in Inpaint. */}
                {!lightbox.inpaint && (
                <button
                  type="button"
                  className="btn btn-small"
                  onClick={() => retryGen(lightbox)}
                >
                  <HistoryIcon size={14} /> Retry
                </button>
                )}
                <button
                  type="button"
                  className="btn btn-small btn-ghost"
                  onClick={() => setPendingDelete(lightbox)}
                >
                  <DeleteIcon size={14} /> Delete
                </button>
                <button
                  type="button"
                  className="btn btn-small btn-ghost lb-body-close"
                  onClick={() => setLightbox(null)}
                >
                  <CloseIcon size={14} /> Close
                </button>
              </div>
              <div className="price-hint">
                b64 payload {Math.round(dataUrlToB64(lightbox.imageUrl).length / 1024)} KB · id{" "}
                {lightbox.id.slice(0, 8)}
              </div>
            </div>
            </div>
            {/* No Retry slot for inpaint results: 3-column dock, no gap. */}
            <div className={lightbox.inpaint ? "lb-dock lb-dock-3" : "lb-dock"} role="group" aria-label="Quick actions">
              <button
                type="button"
                className="btn lb-dock-btn"
                onClick={() => void copyImage(lightbox.imageUrl)}
              >
                <CopyIcon size={16} /> <span>Copy</span>
              </button>
              <button
                type="button"
                className="btn lb-dock-btn"
                onClick={() =>
                  enterInpaint({
                    url: lightbox.imageUrl,
                    kind: "generation",
                    id: lightbox.id,
                    label: (lightbox.inpaint?.instruction || lightbox.prompt).slice(0, 60),
                  })
                }
              >
                <BrushIcon size={16} /> <span>Inpaint</span>
              </button>
              {!lightbox.inpaint && (
              <button
                type="button"
                className="btn lb-dock-btn"
                onClick={() => retryGen(lightbox)}
              >
                <HistoryIcon size={16} /> <span>Retry</span>
              </button>
              )}
              <button
                type="button"
                className="btn lb-dock-btn"
                onClick={() => setLightbox(null)}
              >
                <CloseIcon size={16} /> <span>Close</span>
              </button>
            </div>
        </Dialog>
      )}

      {/* full-size image viewer (references + lightbox image clicks) */}
      {viewer && (
        <Dialog
          label={viewer.gen ? "Generated image" : "Reference image"}
          onClose={() => setViewer(null)}
          overlayClassName="overlay overlay-top viewer-overlay"
          panelClassName="ref-view"
        >
            <div className="ref-view-img" {...viewerSwipe}>
              <img
                src={viewer.url}
                alt={
                  viewer.gen
                    ? viewer.gen.prompt.slice(0, 120) || "Generated image full size"
                    : "Reference full size"
                }
              />
            </div>
            <div className="ref-view-bar">
              <button
                type="button"
                className="btn btn-small"
                onClick={() => void copyImage(viewer.url)}
              >
                <CopyIcon size={14} /> <span>Copy image</span>
              </button>
              <button
                type="button"
                className="btn btn-small"
                aria-label="Load into composer"
                onClick={() => reuseRefs([viewer.url])}
              >
                <UploadIcon size={14} /> <span className="lbl-long">Load into composer</span>
                <span className="lbl-short" aria-hidden="true">Load</span>
              </button>
              <button
                type="button"
                className="btn btn-small"
                onClick={() =>
                  viewer.gen
                    ? enterInpaint({
                        url: viewer.gen.imageUrl,
                        kind: "generation",
                        id: viewer.gen.id,
                        label: (viewer.gen.inpaint?.instruction || viewer.gen.prompt).slice(0, 60),
                      })
                    : enterInpaint({ url: viewer.url, kind: "image", label: "Reference image" })
                }
              >
                <BrushIcon size={14} /> <span>Inpaint</span>
              </button>
              <button
                type="button"
                className="btn btn-small btn-ghost"
                onClick={() => setViewer(null)}
              >
                <CloseIcon size={14} /> <span>Close</span>
              </button>
            </div>
        </Dialog>
      )}

      {/* delete confirmation */}
      {pendingDelete && (
        <Dialog
          role="alertdialog"
          labelledBy="del-title"
          describedBy="del-desc"
          onClose={() => setPendingDelete(null)}
          initialFocusRef={cancelRef}
          overlayClassName="overlay overlay-top overlay-thumb"
        >
            <h3 id="del-title">Delete this image?</h3>
            <p id="del-desc">This removes it from the encrypted library.</p>
            <div className="confirm-actions">
              <button
                ref={cancelRef}
                type="button"
                className="btn btn-small"
                onClick={() => setPendingDelete(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-small btn-danger"
                onClick={() => {
                  const id = pendingDelete.id;
                  setPendingDelete(null);
                  void delGen(id);
                }}
              >
                <DeleteIcon size={14} /> Delete
              </button>
            </div>
        </Dialog>
      )}

      {/* clear-all double confirmation */}
      {clearStep > 0 && (
        <Dialog
          key={clearStep}
          role="alertdialog"
          labelledBy={clearStep === 1 ? "clear-title-1" : "clear-title-2"}
          describedBy={clearStep === 1 ? "clear-desc-1" : "clear-desc-2"}
          onClose={abortClear}
          // Step 1 has no inputs: bottom thumb sheet. Step 2 types DELETE.
          overlayClassName={
            clearStep === 1 ? "overlay overlay-top overlay-thumb" : undefined
          }
          initialFocusRef={clearStep === 1 ? clearCancelRef : clearInputRef}
          // Launched from the Library menu, which closes (unmounting the
          // item) before this opens: return to the stable menu trigger.
          returnFocusRef={libMenuButtonRef}
        >
              {clearStep === 1 ? (
              <>
                <h3 id="clear-title-1">Delete all {generations.length + unreadableIds.length} images?</h3>
                <p id="clear-desc-1">This removes everything from the encrypted library.</p>
                <div className="confirm-actions">
                  <button
                    ref={clearCancelRef}
                    type="button"
                    className="btn btn-small"
                    onClick={abortClear}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-small btn-danger"
                    onClick={() => {
                      setClearText("");
                      setClearStep(2);
                    }}
                  >
                    Continue
                  </button>
                </div>
              </>
            ) : (
              <>
                <h3 id="clear-title-2">Are you absolutely sure?</h3>
                <p id="clear-desc-2">
                  This cannot be undone. All {generations.length + unreadableIds.length} images will be
                  permanently deleted. Type <code>DELETE</code> to confirm.
                </p>
                <input
                  ref={clearInputRef}
                  type="text"
                  className="confirm-input"
                  aria-label="Type DELETE to confirm"
                  placeholder="DELETE"
                  autoComplete="off"
                  spellCheck={false}
                  value={clearText}
                  onChange={(e) => setClearText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && clearText.trim() === "DELETE") {
                      // A run started after the dialog opened must not be
                      // bypassed: keep the dialog and say so.
                      if (runBusy) {
                        pushToast("info", "Still generating — wait for the running batch(es) to finish.");
                        return;
                      }
                      setClearStep(0);
                      setClearText("");
                      void clearAll();
                    }
                  }}
                />
                <div className="confirm-actions">
                  <button
                    type="button"
                    className="btn btn-small"
                    onClick={abortClear}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-small btn-danger"
                    disabled={clearText.trim() !== "DELETE"}
                    onClick={() => {
                      if (runBusy) {
                        pushToast("info", "Still generating — wait for the running batch(es) to finish.");
                        return;
                      }
                      setClearStep(0);
                      setClearText("");
                      void clearAll();
                    }}
                  >
                    <DeleteIcon size={14} /> Delete all
                  </button>
                </div>
              </>
            )}
        </Dialog>
      )}

      {/* api key modal */}
      {keyModalOpen && (
        <Dialog
          labelledBy="key-modal-title"
          onClose={closeKeyModal}
          initialFocusRef={keyInputRef}
        >
            <h3 id="key-modal-title">OpenRouter API key</h3>
            <p>
              Paste your key to enable generation. Without remembering it stays
              in this tab only; remembering stores it encrypted on this device
              and decrypts it only for viewing and generating.
            </p>
            <div className="key-row">
              <input
                ref={keyInputRef}
                type={showKey ? "text" : "password"}
                aria-label="OpenRouter API key"
                placeholder="sk-or-v1-…"
                value={apiKey}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => {
                  setApiKey(normalizeApiKey(e.target.value));
                  // A new key is untested: drop a stale Test verdict so the
                  // header badge never reports the previous key's outcome.
                  setKeyMsg({ text: "", kind: "" });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void doTest();
                }}
              />
              <button
                type="button"
                className="eye"
                title={showKey ? "Hide key" : "Show key"}
                aria-label={showKey ? "Hide key" : "Show key"}
                onClick={() => setShowKey((s) => !s)}
              >
                {showKey ? <EyeOffIcon size={17} /> : <EyeIcon size={17} />}
              </button>
            </div>
            {!looksLikeOpenRouterKey(apiKey) && (
              <div className="key-hint" role="status">
                This doesn&rsquo;t look like an OpenRouter key (they start with sk-or-).
              </div>
            )}
            <div className={keyMsg.kind === "err" ? "key-status err" : "key-status ok"} role={keyMsg.kind === "err" ? "alert" : "status"}>
              {keyMsg.text}
            </div>
            <label className="remember-row">
              <input
                type="checkbox"
                checked={rememberKey}
                onChange={(e) => {
                  const on = e.target.checked;
                  setRememberKey(on);
                  if (!on) void clearApiKeyPayload().catch(() => {});
                }}
              />
              <span>Remember on this device (encrypted)</span>
            </label>
            <div className="confirm-actions">
              <button
                type="button"
                className="btn btn-small btn-ghost"
                onClick={() => closeKeyModal()}
              >
                Close
              </button>
              <button
                type="button"
                className="btn btn-small"
                disabled={testing}
                onClick={() => void doTest()}
              >
                {testing ? "Testing…" : "Test"}
              </button>
            </div>
        </Dialog>
      )}

      {/* passphrase backup / restore */}
      {backupDialog && (
        <Dialog
          key={backupDialog.mode}
          labelledBy="backup-title"
          onClose={abortBackupDialog}
          initialFocusRef={backupFirstInput}
          // Menu-launched like clear-all: return to the menu trigger, which
          // stays mounted while the menu itself closes on item click.
          returnFocusRef={libMenuButtonRef}
        >
            {backupDialog.mode === "export" ? (
              <>
                <h3 id="backup-title">Protect backup</h3>
                <p>
                  The backup restores on any browser with this passphrase (min{" "}
                  {BACKUP_MIN_PASSPHRASE} characters). It can&apos;t be recovered — keep it somewhere
                  safe.
                </p>
                <div className="backup-field">
                  <label htmlFor="backup-pass">Passphrase</label>
                  <input
                    ref={backupFirstInput}
                    id="backup-pass"
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    value={backupPass}
                    onChange={(e) => setBackupPass(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void confirmBackupExport();
                    }}
                  />
                </div>
                <div className="backup-field">
                  <label htmlFor="backup-confirm">Confirm passphrase</label>
                  <input
                    id="backup-confirm"
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    value={backupConfirm}
                    onChange={(e) => setBackupConfirm(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void confirmBackupExport();
                    }}
                  />
                </div>
                <div className="backup-status" aria-live="polite">
                  {backupPass.length > 0 && backupPass.length < BACKUP_MIN_PASSPHRASE
                    ? `At least ${BACKUP_MIN_PASSPHRASE} characters.`
                    : backupConfirm.length > 0 && backupPass !== backupConfirm
                      ? "Passphrases don't match."
                      : ""}
                </div>
                {backupErr !== "" && (
                  <div className="key-status err" role="alert">
                    {backupErr}
                  </div>
                )}
                <div className="confirm-actions">
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    disabled={backupBusy}
                    onClick={abortBackupDialog}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={
                      backupBusy ||
                      backupPass.length < BACKUP_MIN_PASSPHRASE ||
                      backupPass !== backupConfirm
                    }
                    onClick={() => void confirmBackupExport()}
                  >
                    {backupBusy ? "Encrypting…" : "Download backup"}
                  </button>
                </div>
              </>
            ) : backupDialog.hasKeyWrap ? (
              <>
                <h3 id="backup-title">Restore backup</h3>
                <p>
                  {backupDialog.inFile} item{backupDialog.inFile === 1 ? "" : "s"} in file. Enter the
                  passphrase this backup was made with.
                </p>
                <div className="backup-field">
                  <label htmlFor="backup-pass">Passphrase</label>
                  <input
                    ref={backupFirstInput}
                    id="backup-pass"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={backupPass}
                    onChange={(e) => setBackupPass(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void confirmBackupImport();
                    }}
                  />
                </div>
                {backupErr !== "" && (
                  <div className="key-status err" role="alert">
                    {backupErr}
                  </div>
                )}
                <div className="confirm-actions">
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    disabled={backupBusy}
                    onClick={abortBackupDialog}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={backupBusy || backupPass.length < BACKUP_MIN_PASSPHRASE}
                    onClick={() => void confirmBackupImport()}
                  >
                    {backupBusy ? "Restoring…" : "Restore"}
                  </button>
                </div>
              </>
            ) : (
              <>
                <h3 id="backup-title">Restore old backup?</h3>
                <p>
                  This backup has no passphrase key — it restores only on the browser that created
                  it. {backupDialog.inFile} item{backupDialog.inFile === 1 ? "" : "s"} in file;
                  anything that doesn&apos;t decrypt here is skipped, never stored.
                </p>
                {backupErr !== "" && (
                  <div className="key-status err" role="alert">
                    {backupErr}
                  </div>
                )}
                <div className="confirm-actions">
                  <button
                    type="button"
                    className="btn btn-small btn-ghost"
                    disabled={backupBusy}
                    onClick={abortBackupDialog}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    disabled={backupBusy}
                    onClick={() => void confirmBackupImport()}
                  >
                    {backupBusy ? "Restoring…" : "Import anyway"}
                  </button>
                </div>
              </>
            )}
        </Dialog>
      )}

      {/* toasts: polite status for confirmations, alert + sticky for errors */}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={`toast ${t.kind === "info" ? "" : t.kind}`}
            {...(t.kind === "err" ? { role: "alert" } : {})}
          >
            <span className="t-ico" aria-hidden="true">
              {t.kind === "ok" ? (
                <CheckIcon size={15} />
              ) : t.kind === "err" ? (
                <AlertIcon size={15} />
              ) : (
                <SparkIcon size={15} />
              )}
            </span>
            <span>{t.text}</span>
            {t.sticky && (
              <button
                type="button"
                className="icon-btn toast-x"
                aria-label="Dismiss notification"
                onClick={() => dismissToast(t.id)}
              >
                <CloseIcon size={13} />
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
