import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  broadcastLibChanged,
  clearReferences,
  decryptReference,
  deleteReference,
  encryptText,
  listRawReferences,
  saveReference,
  subscribeLibChanged,
  uid,
  updateReference,
} from "../lib/secureStore";
import { copyImageDataUrl, downloadDataUrl, fileToDataUrl, isAccepted, makeThumb } from "../lib/images";
import { useCachedState } from "../lib/uiCache";
import Dialog from "./Dialog";
import SelectMenu from "./SelectMenu";
import {
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  DownloadIcon,
  EditIcon,
  EyeIcon,
  FolderIcon,
  SearchIcon,
  UploadIcon,
} from "./icons";

/**
 * Reference library tab. References are standalone: each one is encrypted in
 * its own IndexedDB store and is never soft-linked to generations, so deleting
 * one here cannot affect anything already generated with it.
 */

export interface ReferenceItem {
  id: string;
  createdAt: number;
  name: string;
  description: string;
  group: string;
  imageUrl: string;
  thumbUrl: string;
}

type SortBy = "newest" | "oldest" | "name" | "name-desc";

const SORTS: Array<{ value: SortBy; label: string }> = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "name", label: "Name A–Z" },
  { value: "name-desc", label: "Name Z–A" },
];

const NO_GROUP = "__none__";

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtSize(dataUrl: string): string {
  const kb = Math.round(((dataUrl.length * 3) / 4 / 1024) * 10) / 10;
  return kb >= 1024 ? `${Math.round(kb / 1024 * 10) / 10} MB` : `${kb} KB`;
}

function stripExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

interface EditDraft {
  id: string;
  name: string;
  description: string;
  group: string;
}

const isText = (value: unknown): value is string => typeof value === "string";
const isSort = (value: unknown): value is SortBy => SORTS.some((s) => s.value === value);
function isEditDraft(value: unknown): value is EditDraft | null {
  if (value === null) return true;
  if (typeof value !== "object" || !value) return false;
  const d = value as Partial<EditDraft>;
  return typeof d.id === "string" && /^[a-zA-Z0-9_-]+$/.test(d.id) &&
    typeof d.name === "string" && d.name.length <= 80 &&
    typeof d.description === "string" && d.description.length <= 400 &&
    typeof d.group === "string" && d.group.length <= 40;
}

export interface ReferencesTabProps {
  /** Load a reference into the composer and jump to the Studio tab. */
  onUseReference: (imageUrl: string) => void;
  /** Open the shared full-size image viewer. */
  onViewImage: (imageUrl: string) => void;
  pushToast: (kind: "ok" | "err" | "info", text: string) => void;
  onCountChange: (n: number) => void;
}

export default function ReferencesTab({
  onUseReference,
  onViewImage,
  pushToast,
  onCountChange,
}: ReferencesTabProps) {
  const [items, setItems] = useState<ReferenceItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [libraryReady, setLibraryReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [search, setSearch] = useCachedState("refs.search", "", isText);
  const [sortBy, setSortBy] = useCachedState<SortBy>("refs.sort", "newest", isSort);
  const [groupFilter, setGroupFilter] = useCachedState("refs.group", "all", isText);
  const [draft, setDraft] = useCachedState<EditDraft | null>("refs.draft", null, isEditDraft);
  const [groupSuggestOpen, setGroupSuggestOpen] = useState(false);
  /** Keyboard-highlighted suggestion (ArrowUp/Down + Enter to pick). */
  const [activeSuggest, setActiveSuggest] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<ReferenceItem | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  /** Ids of stored references that no longer decrypt (key missing). */
  const [unreadableIds, setUnreadableIds] = useState<string[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const editNameRef = useRef<HTMLInputElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const clearCancelRef = useRef<HTMLButtonElement>(null);
  /** Edit target whose trigger regains focus after Save/Cancel. */
  const lastEditedRef = useRef<string | null>(null);
  /** Draft id already given its open-focus: typing in draft fields must not refocus. */
  const focusedDraftId = useRef<string | null>(null);
  const reloadSeq = useRef(0);
  const mutations = useRef(0);
  const beginMutation = useCallback(() => {
    mutations.current += 1;
    reloadSeq.current += 1;
  }, []);
  const endMutation = useCallback(() => {
    mutations.current -= 1;
    reloadSeq.current += 1;
  }, []);

  const reload = useCallback(async () => {
    if (mutations.current > 0) return -1;
    const seq = ++reloadSeq.current;
    try {
      const raw = await listRawReferences();
      const out: ReferenceItem[] = [];
      const bad: string[] = [];
      for (const r of raw) {
        try {
          const { imageUrl, thumbUrl } = await decryptReference(r);
          out.push({
            id: r.id,
            createdAt: r.createdAt,
            name: r.name || "Reference",
            description: r.description || "",
            group: r.group || "",
            imageUrl,
            thumbUrl,
          });
        } catch {
          // Undecryptable (key missing or corrupt): counted, never silent.
          if (typeof r?.id === "string") bad.push(r.id);
        }
      }
      if (seq !== reloadSeq.current || mutations.current > 0) return -1;
      setItems(out);
      setUnreadableIds(bad);
      setLibraryReady(true);
      return out.length;
    } catch {
      if (seq === reloadSeq.current) pushToast("err", "Could not open the encrypted reference library.");
      return -1;
    }
  }, [pushToast]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await reload();
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [reload]);

  useEffect(() => {
    onCountChange(items.length);
  }, [items.length, onCountChange]);

  /* multi-tab: another tab changed the library -> re-list silently */
  useEffect(() => subscribeLibChanged(() => void reload()), [reload]);

  /* upload: from dropzone, file picker or the clipboard */
  const addFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0 || busy) return;
      const bad = list.filter((f) => !isAccepted(f));
      if (bad.length > 0) {
        pushToast("err", "Only PNG, JPG or WebP files.");
        return;
      }
      setBusy(true);
      beginMutation();
      try {
        const base = Date.now();
        let added = 0;
        for (let i = 0; i < list.length; i++) {
          const f = list[i];
          const imageUrl = await fileToDataUrl(f);
          const thumbUrl = await makeThumb(imageUrl).catch(() => imageUrl);
          await saveReference({
            id: uid(),
            createdAt: base + i, // keep intra-batch ordering stable
            name: stripExt(f.name).slice(0, 80) || "Reference",
            description: "",
            group: "",
            imageEnc: await encryptText(imageUrl),
            thumbEnc: await encryptText(thumbUrl),
          });
          added++;
        }
        broadcastLibChanged();
        pushToast("ok", `${added} reference${added === 1 ? "" : "s"} saved to the library.`);
      } catch {
        pushToast("err", "Could not save that image.");
      } finally {
        endMutation();
        await reload();
        setBusy(false);
      }
    },
    [busy, pushToast, reload, beginMutation, endMutation]
  );

  /* paste images straight into the library while this tab is open */
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const files = e.clipboardData?.files;
      if (!files || files.length === 0) return; // text-only paste: stay out entirely
      const images = Array.from(files).filter((f) => f.type.startsWith("image/"));
      if (images.length === 0) return; // no image items: never preventDefault
      void addFiles(images);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [addFiles]);

  /* Esc closes the reference dialogs: Dialog owns it (trap + layered close) */

  /* Edit open moves focus to the name field; Save/Cancel returns it to Edit.
     Keyed on the edited id only: every keystroke replaces the draft object,
     so focusing on the whole object yanked focus back to name per character
     and made the group combobox unusable for typing. */
  useEffect(() => {
    if (!draft) {
      const id = lastEditedRef.current;
      lastEditedRef.current = null;
      focusedDraftId.current = null;
      if (id) {
        document
          .querySelector<HTMLElement>(`[data-ref-edit="${id}"]`)
          ?.focus({ preventScroll: true });
      }
      return;
    }
    if (focusedDraftId.current === draft.id) return;
    focusedDraftId.current = draft.id;
    lastEditedRef.current = draft.id;
    editNameRef.current?.focus({ preventScroll: true });
  }, [draft]);

  const saveDraft = async () => {
    if (!draft) return;
    const target = items.find((i) => i.id === draft.id);
    if (!target) return;
    const name = draft.name.trim().slice(0, 80);
    const description = draft.description.trim().slice(0, 400);
    const group = draft.group.trim().slice(0, 40);
    beginMutation();
    setDraft(null);
    setItems((cur) =>
      cur.map((i) => (i.id === target.id ? { ...i, name, description, group } : i))
    );
    try {
      if (!(await updateReference(target.id, { name, description, group }))) throw new Error("missing");
      broadcastLibChanged();
    } catch {
      pushToast("err", "Could not save the changes.");
    } finally {
      endMutation();
      void reload();
    }
  };

  const remove = async (item: ReferenceItem) => {
    setPendingDelete(null);
    beginMutation();
    setItems((cur) => cur.filter((i) => i.id !== item.id));
    try {
      await deleteReference(item.id);
      broadcastLibChanged();
      pushToast("ok", "Reference deleted.");
    } catch {
      pushToast("err", "Delete failed in storage.");
    } finally {
      endMutation();
      void reload();
    }
    // The dialog opener is gone: land on the library section.
    sectionRef.current?.focus({ preventScroll: true });
  };

  const clearAll = async () => {
    setConfirmClear(false);
    beginMutation();
    setItems([]);
    try {
      await clearReferences();
      const remaining = await listRawReferences();
      if (remaining.length === 0) pushToast("ok", "Reference library cleared.");
      broadcastLibChanged();
    } catch {
      pushToast("err", "Clear failed in storage.");
    } finally {
      endMutation();
      void reload();
    }
    sectionRef.current?.focus({ preventScroll: true });
  };

  const copyRef = async (imageUrl: string) => {
    try {
      await copyImageDataUrl(imageUrl);
      pushToast("ok", "Image copied.");
    } catch {
      pushToast("err", "Copy failed in this browser.");
    }
  };

  /** Drop stored references that no longer decrypt (key missing or corrupt). */
  const deleteUnreadable = async () => {
    const ids = unreadableIds;
    if (ids.length === 0) return;
    beginMutation();
    try {
      for (const id of ids) {
        try {
          await deleteReference(id);
        } catch {
          /* keep going; reload reconciles */
        }
      }
      broadcastLibChanged();
      pushToast("ok", `Removed ${ids.length} unreadable item(s).`);
    } catch {
      pushToast("err", "Could not remove unreadable items.");
    } finally {
      endMutation();
      await reload();
    }
  };

  const groups = useMemo(() => {
    const set = new Set<string>();
    for (const i of items) if (i.group) set.add(i.group);
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [items]);

  // Cached selections can refer to items or groups removed in another tab.
  // Wait for the library to load before reconciling them.
  useEffect(() => {
    if (!libraryReady) return;
    if (draft && !items.some((item) => item.id === draft.id)) setDraft(null);
    if (groupFilter !== "all" && groupFilter !== NO_GROUP && !groups.includes(groupFilter)) {
      setGroupFilter("all");
    }
  }, [libraryReady, items, draft, groupFilter, groups, setDraft, setGroupFilter]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = items.filter((i) => {
      if (groupFilter === NO_GROUP && i.group) return false;
      if (groupFilter !== "all" && groupFilter !== NO_GROUP && i.group !== groupFilter) {
        return false;
      }
      if (q && !`${i.name} ${i.description}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const byName = (a: ReferenceItem, b: ReferenceItem) =>
      a.name.localeCompare(b.name) || a.createdAt - b.createdAt;
    if (sortBy === "newest") return [...out].sort((a, b) => b.createdAt - a.createdAt);
    if (sortBy === "oldest") return [...out].sort((a, b) => a.createdAt - b.createdAt);
    if (sortBy === "name-desc") return [...out].sort((a, b) => byName(b, a));
    return [...out].sort(byName);
  }, [items, search, groupFilter, sortBy]);

  return (
    <>
      <section ref={sectionRef} id="ref-library" tabIndex={-1} className="panel refs-panel" aria-label="Reference library">
        <div className="refs-drop">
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
            <span className="dz-title">
              {busy ? "Saving…" : "Drop images here, click to browse, or paste from clipboard"}
            </span>
            <span className="dz-sub">
              PNG · JPG · WebP — resized to max 2048px in browser, then encrypted locally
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
        </div>

        <div className="gallery-bar">
          <div className="search">
            <span className="icon">
              <SearchIcon size={16} />
            </span>
            <input
              type="text"
              aria-label="Search references"
              placeholder="Search names and descriptions…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <SelectMenu
            label="Filter by group"
            className="select-menu"
            style={{ width: "auto" }}
            value={groupFilter}
            options={[
              { value: "all", label: "All groups" },
              { value: NO_GROUP, label: "Ungrouped" },
              ...groups.map((g) => ({ value: g, label: g })),
            ]}
            onChange={setGroupFilter}
          />
          <SelectMenu
            label="Sort references"
            className="select-menu"
            style={{ width: "auto" }}
            value={sortBy}
            options={SORTS.map((s) => ({ value: s.value, label: s.label }))}
            onChange={(v) => setSortBy(v as SortBy)}
          />
          <div className="tool-row">
            <button
              type="button"
              className="btn btn-small btn-ghost"
              disabled={(items.length === 0 && unreadableIds.length === 0) || busy}
              onClick={() => setConfirmClear(true)}
            >
              <DeleteIcon size={14} /> Clear
            </button>
          </div>
        </div>

        {!loading && unreadableIds.length > 0 && (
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

        {loading ? (
          <div className="grid">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <div className="skel" key={i}>
                <div className="ph" />
                <div className="ln" />
              </div>
            ))}
          </div>
        ) : visible.length === 0 ? (
          <div className="empty">
            <h3>{items.length === 0 ? "No references yet" : "Nothing matches"}</h3>
            <p>
              {items.length === 0
                ? "Upload images here to reuse them as generation references. They stay encrypted in this browser and are never linked to your generations."
                : "Try a different search or group filter."}
            </p>
          </div>
        ) : (
          <div className="grid">
            {visible.map((r) => {
              const editing = draft?.id === r.id;
              const suggestions = editing
                ? groups
                    .filter((g) =>
                      g.toLowerCase().includes((draft?.group ?? "").trim().toLowerCase())
                    )
                    .slice(0, 8)
                : [];
              return (
                <article className={editing ? "card ref-card editing" : "card ref-card"} key={r.id}>
                  <button
                    type="button"
                    className="thumb"
                    title="View full size"
                    aria-label={`View ${r.name} full size`}
                    onClick={() => onViewImage(r.imageUrl)}
                  >
                    <img src={r.thumbUrl} alt="" loading="lazy" />
                    <span className="size-tag">{fmtSize(r.imageUrl)}</span>
                  </button>
                  <div className="body">
                    {editing ? (
                      <div className="ref-edit">
                        <input
                          ref={editNameRef}
                          type="text"
                          aria-label="Reference name"
                          placeholder="Name"
                          maxLength={80}
                          value={draft!.name}
                          onChange={(e) => setDraft({ ...draft!, name: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void saveDraft();
                            if (e.key === "Escape") setDraft(null);
                          }}
                        />
                        <textarea
                          aria-label="Reference description"
                          placeholder="Description (optional)"
                          maxLength={400}
                          value={draft!.description}
                          onChange={(e) => setDraft({ ...draft!, description: e.target.value })}
                        />
                        <div className="ref-suggest">
                          <input
                            type="text"
                            role="combobox"
                            aria-expanded={groupSuggestOpen}
                            aria-controls="ref-group-list"
                            aria-autocomplete="list"
                            aria-activedescendant={
                              groupSuggestOpen && suggestions.length > 0
                                ? `ref-group-opt-${Math.min(activeSuggest, suggestions.length - 1)}`
                                : undefined
                            }
                            aria-label="Reference group"
                            placeholder="Group (optional)"
                            maxLength={40}
                            autoComplete="off"
                            value={draft!.group}
                            onChange={(e) => {
                              setDraft({ ...draft!, group: e.target.value });
                              setGroupSuggestOpen(true);
                              setActiveSuggest(0);
                            }}
                            onFocus={() => setGroupSuggestOpen(true)}
                            onBlur={(e) => {
                              // Let focus move into the suggestion list (Tab/mouse).
                              if (
                                e.currentTarget
                                  .closest(".ref-suggest")
                                  ?.contains(e.relatedTarget as Node)
                              ) {
                                return;
                              }
                              setGroupSuggestOpen(false);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "ArrowDown") {
                                e.preventDefault();
                                setGroupSuggestOpen(true);
                                setActiveSuggest((a) =>
                                  suggestions.length ? (a + 1) % suggestions.length : 0
                                );
                              } else if (e.key === "ArrowUp") {
                                e.preventDefault();
                                setGroupSuggestOpen(true);
                                setActiveSuggest((a) =>
                                  suggestions.length
                                    ? (a - 1 + suggestions.length) % suggestions.length
                                    : 0
                                );
                              } else if (e.key === "Enter") {
                                if (groupSuggestOpen && suggestions.length > 0) {
                                  // Pick the highlighted suggestion, don't save yet.
                                  e.preventDefault();
                                  setDraft({
                                    ...draft!,
                                    group:
                                      suggestions[
                                        Math.min(activeSuggest, suggestions.length - 1)
                                      ],
                                  });
                                  setGroupSuggestOpen(false);
                                } else void saveDraft();
                              } else if (e.key === "Escape") {
                                if (groupSuggestOpen) setGroupSuggestOpen(false);
                                else setDraft(null);
                              }
                            }}
                          />
                          {groupSuggestOpen && suggestions.length > 0 && (
                            <div
                              id="ref-group-list"
                              className="ref-suggest-pop"
                              role="listbox"
                              aria-label="Existing groups"
                            >
                              {suggestions.map((g, gi) => (
                                <button
                                  key={g}
                                  id={`ref-group-opt-${gi}`}
                                  type="button"
                                  role="option"
                                  aria-selected={gi === Math.min(activeSuggest, suggestions.length - 1)}
                                  onMouseDown={(e) => {
                                    e.preventDefault();
                                    setDraft({ ...draft!, group: g });
                                    setGroupSuggestOpen(false);
                                  }}
                                >
                                  {g}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                        <div className="ref-edit-actions">
                          <button
                            type="button"
                            className="btn btn-small btn-ghost"
                            onClick={() => setDraft(null)}
                          >
                            Cancel
                          </button>
                          <button type="button" className="btn btn-small" onClick={() => void saveDraft()}>
                            Save
                          </button>
                        </div>
                      </div>
                    ) : (
                      <>
                        <div className="name" title={r.name}>
                          {r.name}
                        </div>
                        <div className="desc">{r.description}</div>
                        <div className="meta">
                          {r.group && (
                            <span className="tag group-tag">
                              <FolderIcon size={10} /> {r.group}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-small ref-use"
                          onClick={() => onUseReference(r.imageUrl)}
                        >
                          <UploadIcon size={14} /> Use as reference
                        </button>
                        <div className="foot">
                          <span className="time">Added {fmtTime(r.createdAt)}</span>
                          <span className="actions">
                            <button
                              type="button"
                              className="icon-btn"
                              title="View full size"
                              aria-label={`View ${r.name} full size`}
                              onClick={() => onViewImage(r.imageUrl)}
                            >
                              <EyeIcon size={15} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="Edit name, description or group"
                              aria-label={`Edit ${r.name}`}
                              data-ref-edit={r.id}
                              onClick={() =>
                                setDraft({
                                  id: r.id,
                                  name: r.name,
                                  description: r.description,
                                  group: r.group,
                                })
                              }
                            >
                              <EditIcon size={15} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="Copy image"
                              aria-label={`Copy ${r.name}`}
                              onClick={() => void copyRef(r.imageUrl)}
                            >
                              <CopyIcon size={15} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="Download PNG"
                              aria-label={`Download ${r.name}`}
                              onClick={() =>
                                downloadDataUrl(r.imageUrl, `imaginegenie-ref-${r.id.slice(0, 8)}.png`)
                              }
                            >
                              <DownloadIcon size={15} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="Delete"
                              aria-label={`Delete ${r.name}`}
                              onClick={() => setPendingDelete(r)}
                            >
                              <DeleteIcon size={15} />
                            </button>
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {pendingDelete && (
        <Dialog
          role="alertdialog"
          labelledBy="ref-del-title"
          describedBy="ref-del-desc"
          onClose={() => setPendingDelete(null)}
          initialFocusRef={deleteCancelRef}
          overlayClassName="overlay overlay-top overlay-thumb"
        >
            <h3 id="ref-del-title">Delete this reference?</h3>
            <p id="ref-del-desc">
              Removes “{pendingDelete.name}” from the encrypted library. Images already generated
              with it are not affected.
            </p>
            <div className="confirm-actions">
              <button
                ref={deleteCancelRef}
                type="button"
                className="btn btn-small"
                onClick={() => setPendingDelete(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-small btn-danger"
                onClick={() => void remove(pendingDelete)}
              >
                <DeleteIcon size={14} /> Delete
              </button>
            </div>
        </Dialog>
      )}

      {confirmClear && (
        <Dialog
          role="alertdialog"
          labelledBy="ref-clear-title"
          describedBy="ref-clear-desc"
          onClose={() => setConfirmClear(false)}
          initialFocusRef={clearCancelRef}
          overlayClassName="overlay overlay-top overlay-thumb"
        >
            <h3 id="ref-clear-title">Delete all {items.length} references?</h3>
            <p id="ref-clear-desc">
              This removes every saved reference from the encrypted library. Images already
              generated with them are not affected.
            </p>
            <div className="confirm-actions">
              <button
                ref={clearCancelRef}
                type="button"
                className="btn btn-small"
                onClick={() => setConfirmClear(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-small btn-danger"
                onClick={() => void clearAll()}
              >
                <DeleteIcon size={14} /> Delete all
              </button>
            </div>
        </Dialog>
      )}
    </>
  );
}
