/**
 * Cross-tab run fencing via Web Locks (`imaginegenie-activity`).
 *
 * Studio batches and Inpaint runs each hold a shared lock for their whole
 * lifetime; Clear and backup-restore take an exclusive lock with
 * `ifAvailable`, so a live run in ANY tab refuses the wipe instead of
 * racing its paid saves. Where Web Locks are unsupported the module falls
 * back to local-only behavior: acquiring is a no-op and exclusives just
 * run (the same-tab runBusy guards still apply).
 */

const ACTIVITY_LOCK = "imaginegenie-activity";

function lockManager(): LockManager | null {
  try {
    const nav = globalThis.navigator as Navigator & { locks?: LockManager };
    return nav?.locks ?? null;
  } catch {
    return null;
  }
}

/**
 * Hold a shared activity lock for a run's lifetime. The returned release
 * is idempotent — call it exactly once per exit path; double-calls are
 * harmless. Resolves only once the lock is granted (shared grants queue
 * behind a brief exclusive holder instead of failing).
 */
export async function acquireActivity(): Promise<() => void> {
  const mgr = lockManager();
  if (!mgr) return () => {};
  let releaseHold!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let granted!: () => void;
  const isGranted = new Promise<void>((resolve) => {
    granted = resolve;
  });
  let released = false;
  try {
    // Never awaited here: the request promise settles only when the hold
    // resolves. Grant arrival is the signal to hand back the release.
    void mgr
      .request(ACTIVITY_LOCK, { mode: "shared" }, async () => {
        granted();
        await held;
      })
      .catch(() => {
        // Aborted while queued (or a lock error): unblock the acquirer.
        granted();
      });
  } catch {
    return () => {};
  }
  await isGranted;
  return () => {
    if (released) return;
    released = true;
    releaseHold();
  };
}

/**
 * Run `fn` under an exclusive activity lock, taken only when no run holds
 * a shared one. Returns `{ok:false}` — without running `fn` — while
 * another tab is generating. An `fn` that starts but throws still throws
 * (never masked as unavailable).
 *
 * Availability is checked with `query()` first: some Chromium builds grant
 * an `ifAvailable` request immediately instead of refusing it, so the
 * option alone cannot be trusted — but `query()` reports held locks
 * faithfully and the plain exclusive request still serializes behind a
 * shared holder as a backstop. The query-then-request race is harmless:
 * at worst the exclusive queues behind a just-started run (safe, brief),
 * never interleaves with it.
 */
export async function withExclusiveActivity<T>(
  fn: () => Promise<T>
): Promise<{ ok: true; value: T } | { ok: false }> {
  const mgr = lockManager();
  if (!mgr) return { ok: true, value: await fn() };
  try {
    const state = await mgr.query();
    const busy = [...(state.held ?? []), ...(state.pending ?? [])].some(
      (h) => h.name === ACTIVITY_LOCK && h.mode === "shared"
    );
    if (busy) return { ok: false };
  } catch {
    // Query unavailable: fall through to the ifAvailable attempt below.
  }
  let started = false;
  try {
    const out = await mgr.request(
      ACTIVITY_LOCK,
      { mode: "exclusive", ifAvailable: true },
      async () => {
        started = true;
        const value = await fn();
        return { value };
      }
    );
    // ifAvailable: resolves undefined when the lock is held elsewhere.
    if (!out) return { ok: false };
    return { ok: true, value: out.value };
  } catch (e) {
    if (started) throw e;
    return { ok: false };
  }
}
