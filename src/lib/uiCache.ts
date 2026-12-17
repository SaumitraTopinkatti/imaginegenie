/** Per-tab, encrypted and versioned UI drafts. Never stores credentials. */
import { useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { decryptText, encryptText, initCrypto, type EncryptedPayload } from "./secureStore";

const DB = "imaginegenie-ui-cache";
const STORE = "drafts";
const SESSION_KEY = "imaginegenie-ui-session-v1";
const VERSION = 1;
type Entry = { id: string; version: number; payload: EncryptedPayload };
const values = new Map<string, unknown>();
const writes = new Map<string, { pending: string | null; running: boolean }>();
let database: IDBDatabase | null = null;
let session = "";
let failure = false;
function reportFailure(): void {
  if (failure) return;
  failure = true;
  window.dispatchEvent(new Event("imaginegenie-ui-cache-error"));
}
export function uiCacheFailed(): boolean { return failure; }

/** Called before mounting React. Failure leaves the app usable with defaults. */
export async function loadUiCache(): Promise<void> {
  let expired = false;
  let timer = 0;
  await Promise.race([
    load().catch(() => {}),
    new Promise<void>((resolve) => {
      timer = window.setTimeout(() => { expired = true; reportFailure(); resolve(); }, 3000);
    }),
  ]);
  window.clearTimeout(timer);

  async function load(): Promise<void> {
  try {
    session = sessionStorage.getItem(SESSION_KEY) || crypto.randomUUID();
    sessionStorage.setItem(SESSION_KEY, session);
    await initCrypto();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("UI cache is blocked"));
    });
    if (expired) { db.close(); return; }
    const rows = await new Promise<Entry[]>((resolve, reject) => {
      const prefix = `${session}:`;
      const req = db.transaction(STORE, "readonly").objectStore(STORE)
        .getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
      req.onsuccess = () => resolve(req.result as Entry[]);
      req.onerror = () => reject(req.error);
    });
    const loaded = new Map<string, unknown>();
    for (const row of rows) {
      if (!row || row.version !== VERSION || typeof row.id !== "string" || !row.id.startsWith(`${session}:`)) continue;
      try {
        loaded.set(row.id.slice(session.length + 1), JSON.parse(await decryptText(row.payload)) as unknown);
      } catch { /* Corrupt or obsolete entries are ignored independently. */ }
    }
    if (expired) { db.close(); return; }
    database = db;
    db.onversionchange = () => { db.close(); database = null; };
    for (const [key, value] of loaded) values.set(key, value);
  } catch { reportFailure(); /* The app still starts with defaults. */ }
  }
}

function save(key: string, value: unknown): void {
  values.set(key, value);
  if (!database || !session) return;
  const slot = writes.get(key) ?? { pending: null, running: false };
  slot.pending = JSON.stringify(value);
  writes.set(key, slot);
  if (slot.running) return;
  slot.running = true;
  void (async () => {
    while (slot.pending !== null) {
      const json = slot.pending;
      slot.pending = null;
      try {
        const payload = await encryptText(json);
        const db = database;
        if (!db) break;
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE, "readwrite");
          tx.objectStore(STORE).put({ id: `${session}:${key}`, version: VERSION, payload } satisfies Entry);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
      } catch { reportFailure(); /* Quota and private-mode failures do not break the UI. */ }
    }
    slot.running = false;
  })();
}

export function useCachedState<T>(
  key: string,
  initial: T,
  validate: (value: unknown) => value is T
): [T, Dispatch<SetStateAction<T>>] {
  const [state, setState] = useState<T>(() => {
    const cached = values.get(key);
    try { return validate(cached) ? cached : initial; } catch { return initial; }
  });
  useEffect(() => { save(key, state); }, [key, state]);
  return [state, setState];
}

/** Restore once content grows enough; user scrolling always wins. */
export function useScrollCache(key: string, ref: RefObject<HTMLElement | null>, ready = true): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || !ready) return;
    const cached = values.get(key);
    const target = typeof cached === "number" && Number.isFinite(cached) && cached >= 0 ? cached : 0;
    let restoring = target > 0;
    const restore = () => {
      if (!restoring) return;
      el.scrollTop = target;
      if (el.scrollTop >= target - 1) restoring = false;
    };
    const user = () => { restoring = false; };
    const onScroll = () => { if (!restoring) save(key, el.scrollTop); };
    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", user, { passive: true });
    el.addEventListener("touchstart", user, { passive: true });
    el.addEventListener("pointerdown", user, { passive: true });
    el.addEventListener("keydown", user);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(restore);
    observer?.observe(el);
    for (const child of Array.from(el.children)) observer?.observe(child);
    const frame = requestAnimationFrame(restore);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", user);
      el.removeEventListener("touchstart", user);
      el.removeEventListener("pointerdown", user);
      el.removeEventListener("keydown", user);
    };
  }, [key, ref, ready]);
}

/** Window scroll is route-specific; wait for late-loading content before clamping. */
export function useWindowScrollCache(route: string, ready = true): void {
  useEffect(() => {
    if (!ready) return;
    const key = `window-scroll.${route}`;
    const cached = values.get(key);
    const target = typeof cached === "number" && Number.isFinite(cached) && cached >= 0 ? cached : 0;
    let restoring = true;
    const restore = () => {
      if (!restoring) return;
      window.scrollTo(window.scrollX, target);
      if (window.scrollY >= target - 1) restoring = false;
    };
    const user = () => { restoring = false; };
    const onScroll = () => { if (!restoring) save(key, window.scrollY); };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("wheel", user, { passive: true });
    window.addEventListener("touchstart", user, { passive: true });
    window.addEventListener("pointerdown", user, { passive: true });
    window.addEventListener("keydown", user);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(restore);
    observer?.observe(document.body);
    const frame = requestAnimationFrame(restore);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("wheel", user);
      window.removeEventListener("touchstart", user);
      window.removeEventListener("pointerdown", user);
      window.removeEventListener("keydown", user);
    };
  }, [route, ready]);
}
