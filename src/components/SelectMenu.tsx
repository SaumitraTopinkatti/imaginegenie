import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronDownIcon } from "./icons";

export interface SelectMenuOption {
  value: string;
  label: string;
}

interface SelectMenuProps {
  label: string;
  value: string;
  options: SelectMenuOption[];
  onChange: (value: string) => void;
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  describedBy?: string;
  id?: string;
}

const POP_MAX = 320;
const GAP = 4;

/**
 * Custom-styled select that keeps native semantics for free: the trigger is
 * a real button (role=combobox), focus never leaves it, and the popup is a
 * plain listbox that takes no Tab focus. No history layer — opening the
 * menu must not add a Back-to-close entry.
 */
export default function SelectMenu({
  label,
  value,
  options,
  onChange,
  className,
  style,
  disabled,
  describedBy,
  id,
}: SelectMenuProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [popStyle, setPopStyle] = useState<CSSProperties | null>(null);
  const [portalNode, setPortalNode] = useState<HTMLElement | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);
  const modeRef = useRef<"fixed" | "absolute">("fixed");
  const typeRef = useRef({ buf: "", at: 0 });
  const listId = `select-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const selectedIndex = options.findIndex((o) => o.value === value);
  const selectedLabel = options[selectedIndex]?.label ?? "";

  const close = () => {
    // Fresh buffer next open: a closed menu always starts a new typeahead run.
    typeRef.current = { buf: "", at: 0 };
    setOpen(false);
  };

  const openMenu = () => {
    setActive(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  };

  const commit = (i: number) => {
    const opt = options[i];
    if (!opt) return;
    if (opt.value !== value) onChange(opt.value);
    setOpen(false);
    btnRef.current?.focus({ preventScroll: true });
  };

  const step = (delta: number) => {
    if (options.length === 0) return;
    setActive((a) => (a + delta + options.length) % options.length);
  };

  // Position the popup on open. Inside a modal sheet (mobile composer /
  // inpaint: the aria-modal wrapper is display:contents) portal into that
  // wrapper and position absolute relative to the nearest positioned scroll
  // host so the popup rides host scrolling. Everywhere else portal into the
  // nearest landmark with fixed positioning, flipping above when space
  // below runs out.
  // Fixed popups track the trigger on outer scroll (spurious scrolls from
  // image loads / scroll anchoring must not kill the menu, and auto-scroll
  // into view must not detach it); only a trigger scrolled out of view
  // closes the menu.
  const positionRef = useRef((): { node: HTMLElement; style: CSSProperties } | null => null);
  positionRef.current = () => {
    const btn = btnRef.current;
    if (!btn) return null;
    const rect = btn.getBoundingClientRect();
    const modal = btn.closest('[aria-modal="true"]') as HTMLElement | null;
    const host =
      modal !== null
        ? ((btn.closest(".composer, .inpaint-sheet") ??
            btn.closest('[role="dialog"]')) as HTMLElement | null)
        : null;
    const positioned = host !== null && getComputedStyle(host).position !== "static";
    if (modal !== null && host !== null && positioned) {
      modeRef.current = "absolute";
      const hr = host.getBoundingClientRect();
      const contentTop = rect.top - hr.top + host.scrollTop;
      const contentBottom = rect.bottom - hr.top + host.scrollTop;
      const visTop = host.scrollTop;
      const visBottom = host.scrollTop + host.clientHeight;
      const belowAvail = visBottom - contentBottom - GAP - 8;
      const aboveAvail = contentTop - visTop - GAP - 8;
      const need = Math.min(POP_MAX, options.length * 40 + 8);
      const dir = belowAvail >= need || belowAvail >= aboveAvail ? "below" : "above";
      const width = Math.max(0, Math.min(rect.width, host.clientWidth - 16));
      const left = Math.min(
        Math.max(rect.left - hr.left + host.scrollLeft, host.scrollLeft + 8),
        Math.max(host.scrollLeft + 8, host.scrollLeft + host.clientWidth - width - 8)
      );
      const style: CSSProperties =
        dir === "below"
          ? {
              position: "absolute",
              top: contentBottom + GAP,
              left,
              width,
              maxHeight: Math.min(POP_MAX, Math.max(48, belowAvail)),
            }
          : {
              position: "absolute",
              bottom: host.scrollHeight - contentTop + GAP,
              left,
              width,
              maxHeight: Math.min(POP_MAX, Math.max(48, aboveAvail)),
            };
      return { node: modal, style };
    }
    modeRef.current = "fixed";
    // Trigger scrolled out of the viewport: the menu has nothing to anchor
    // to anymore.
    if (rect.bottom < 0 || rect.top > window.innerHeight) return null;
    // Fixed positioning is viewport-relative whatever the DOM parent, so
    // portal into the nearest landmark: axe's region rule requires page
    // content to live inside landmarks (a body-level popup would flag).
    // None of these containers create a fixed containing block (no
    // transform/filter), so the popup never detaches from the viewport.
    const landmark = btn.closest(
      "main, header, footer, nav, article, aside, section, " +
        "[role=main], [role=navigation], [role=complementary], " +
        "[role=banner], [role=contentinfo]"
    );
    const belowAvail = window.innerHeight - rect.bottom - GAP - 8;
    const aboveAvail = rect.top - GAP - 8;
    const need = Math.min(POP_MAX, options.length * 40 + 8);
    const dir = belowAvail >= need || belowAvail >= aboveAvail ? "below" : "above";
    const width = Math.max(0, Math.min(rect.width, window.innerWidth - 16));
    const left = Math.min(Math.max(rect.left, 8), Math.max(8, window.innerWidth - width - 8));
    const style: CSSProperties =
      dir === "below"
        ? {
            position: "fixed",
            top: rect.bottom + GAP,
            left,
            width,
            maxHeight: Math.min(POP_MAX, Math.max(48, belowAvail)),
          }
        : {
            position: "fixed",
            bottom: window.innerHeight - rect.top + GAP,
            left,
            width,
            maxHeight: Math.min(POP_MAX, Math.max(48, aboveAvail)),
          };
    return { node: (landmark ?? document.body) as HTMLElement, style };
  };

  useLayoutEffect(() => {
    if (!open) {
      setPopStyle(null);
      setPortalNode(null);
      return;
    }
    const placed = positionRef.current();
    if (!placed) {
      setOpen(false);
      return;
    }
    setPortalNode(placed.node);
    setPopStyle(placed.style);
  }, [open, options.length]);

  const sameStyle = (a: CSSProperties | null, b: CSSProperties) =>
    a !== null &&
    a.top === b.top &&
    a.bottom === b.bottom &&
    a.left === b.left &&
    a.width === b.width &&
    a.maxHeight === b.maxHeight &&
    a.position === b.position;

  // Dismiss: outside pointerdown, focus leaving both nodes, window resize.
  // Outer scroll repositions fixed popups (absolute ones ride their host);
  // a trigger scrolled out of view closes the menu instead.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (btnRef.current?.contains(t) || popRef.current?.contains(t)) return;
      close();
    };
    const onFocus = () => {
      const a = document.activeElement;
      if (btnRef.current?.contains(a) || popRef.current?.contains(a)) return;
      close();
    };
    const onResize = () => close();
    const onScroll = (e: Event) => {
      if (popRef.current?.contains(e.target as Node)) return;
      if (modeRef.current !== "fixed") return;
      const placed = positionRef.current();
      if (!placed) {
        close();
        return;
      }
      setPopStyle((prev) => (sameStyle(prev, placed.style) ? prev : placed.style));
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("focusin", onFocus);
    window.addEventListener("resize", onResize);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("focusin", onFocus);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  // Keep the active option scrolled within the list (manual math: never
  // scrolls the page, unlike scrollIntoView).
  useEffect(() => {
    if (!open) return;
    const list = popRef.current;
    const el = itemRefs.current[active];
    if (!list || !el) return;
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight;
  }, [open, active]);

  const onTriggerKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "Escape") {
      if (open) {
        // Own Escape: the mobile sheet / app handlers must not also fire.
        e.stopPropagation();
        e.preventDefault();
        close();
      }
      return;
    }
    if (e.key === "Tab") {
      if (open) close();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === " ") {
      e.preventDefault();
      if (!open) openMenu();
      else step(e.key === "ArrowUp" ? -1 : 1);
      return;
    }
    if (e.key === "Enter") {
      if (open) {
        // Block the button's native Enter-click (would just toggle).
        e.preventDefault();
        commit(active);
      }
      return;
    }
    if (e.key === "Home") {
      if (open) {
        e.preventDefault();
        setActive(0);
      }
      return;
    }
    if (e.key === "End") {
      if (open) {
        e.preventDefault();
        setActive(options.length - 1);
      }
      return;
    }
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = Date.now();
      const t = typeRef.current;
      if (now - t.at > 500) t.buf = "";
      t.at = now;
      t.buf += e.key.toLowerCase();
      const base = open ? active : selectedIndex >= 0 ? selectedIndex : 0;
      if (!open) openMenu();
      const n = options.length;
      let hit = -1;
      for (let k = 1; k <= n; k++) {
        const i = (base + k) % n;
        if (options[i].label.toLowerCase().startsWith(t.buf)) {
          hit = i;
          break;
        }
      }
      // Repeated single char with no multi-char match cycles same-initials.
      if (hit < 0 && t.buf.length > 1 && t.buf.split("").every((c) => c === t.buf[0])) {
        const ch = t.buf[0];
        for (let k = 1; k <= n; k++) {
          const i = (base + k) % n;
          if (options[i].label.toLowerCase().startsWith(ch)) {
            hit = i;
            break;
          }
        }
      }
      if (hit >= 0) setActive(hit);
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        aria-describedby={describedBy}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-opt-${active}` : undefined}
        data-value={value}
        id={id}
        className={className}
        style={style}
        disabled={disabled}
        onClick={() => {
          if (open) close();
          else openMenu();
        }}
        onKeyDown={onTriggerKey}
      >
        <span className="select-value">{selectedLabel}</span>
        <ChevronDownIcon size={15} className="select-chev" />
      </button>
      {open &&
        portalNode !== null &&
        popStyle !== null &&
        createPortal(
          <div
            ref={popRef}
            id={listId}
            role="listbox"
            aria-label={label}
            tabIndex={-1}
            className="select-pop"
            style={popStyle}
            onMouseDown={(e) => e.preventDefault()}
          >
            {options.map((o, i) => (
              <div
                key={o.value}
                ref={(el) => {
                  itemRefs.current[i] = el;
                }}
                id={`${listId}-opt-${i}`}
                role="option"
                // Programmatically focusable only (lint): Tab never lands
                // here, focus stays on the trigger for the whole interaction.
                tabIndex={-1}
                aria-selected={o.value === value}
                data-active={i === active}
                className="select-option"
                onMouseEnter={() => setActive(i)}
                onClick={() => commit(i)}
              >
                <span className="select-option-label">{o.label}</span>
                {o.value === value && <CheckIcon size={14} className="opt-check" />}
              </div>
            ))}
          </div>,
          portalNode
        )}
    </>
  );
}
