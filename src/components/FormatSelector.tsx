'use client';

import React, { useState, useMemo, useCallback, useEffect, useLayoutEffect, useRef, useId } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from '#intl';
import {
  CATEGORY_ORDER,
  CLIENT_FORMAT_REGISTRY,
  getAllClientFormats,
  type ClientFormatSummary,
} from '@/lib/registry-client';
import { canonicalFormat, collapseAliases } from '@/lib/format-aliases';
import { FormatSelectorBody, formatLabel } from './workbench/FormatSelectorView';
import { usePopoverDismiss } from './workbench/usePopoverDismiss';

/** What a picker offers and reports, which the button that opens it takes as its own props. */
export interface FormatChoiceProps {
  availableFormats?: readonly ClientFormatSummary[]; selectedFormatId?: string; sourceFormat?: string;
  onSelect: (formatId: string) => void; title?: string;
}

export interface FormatSelectorProps extends FormatChoiceProps {
  /** The button the popover hangs from, where focus returns when it closes. */
  triggerRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}

/** The reference popover: 352 px wide, 321 px tall (a 33 px search over a 288 px body), 2 px under its trigger. */
const PANEL_WIDTH = 352;
const PANEL_HEIGHT = 321;
const PANEL_GAP = 2;
const VIEWPORT_GUTTER = 8;
/** Under the sticky header (z-40) and over the pinned queue bar (z-30): it scrolls under the header with its trigger. */
const PANEL_CLASS = 'fixed z-[35] m-0 p-0 rounded-xs bg-surface border border-rule shadow-elev-1 overflow-hidden flex flex-col text-ink text-left select-none';
const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function sortFormatCategories(keys: Iterable<string>): string[] {
  const orderList = CATEGORY_ORDER as readonly string[];
  return Array.from(keys).sort((a, b) => {
    const idxA = orderList.indexOf(a.toLowerCase());
    const idxB = orderList.indexOf(b.toLowerCase());
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    return idxB !== -1 ? 1 : a.localeCompare(b);
  });
}

function resolveInitialCategory(currentFormatId: string | undefined, sourceFormat: string | undefined, allFormats: ClientFormatSummary[], categories: string[]): string {
  const valid = (cat: string | undefined) => (cat && categories.includes(cat) ? cat : null);
  const source = sourceFormat?.toLowerCase();
  return (
    valid(allFormats.find((f) => f.id === currentFormatId)?.category) ??
    valid(source ? CLIENT_FORMAT_REGISTRY[source]?.category : undefined) ??
    categories[0] ??
    'document'
  );
}

const byLabel = (a: ClientFormatSummary, b: ClientFormatSummary) => {
  const [labelA, labelB] = [formatLabel(a), formatLabel(b)];
  if (labelA === labelB) return 0;
  return labelA < labelB ? -1 : 1;
};

/** The formats of each category, alphabetically by label, as the reference lists them. */
function groupFormatsByCategory(allFormats: ClientFormatSummary[]): Map<string, ClientFormatSummary[]> {
  const map = new Map<string, ClientFormatSummary[]>();
  for (const fmt of allFormats) {
    const cat = fmt.category || 'document';
    const group = map.get(cat);
    if (group) group.push(fmt);
    else map.set(cat, [fmt]);
  }
  for (const group of map.values()) group.sort(byLabel);
  return map;
}

/** The formats a search names: by id, extension or name, and an alias offered alone by the format it stands for (tgz finds TAR.GZ). */
function filterDisplayedFormats(allFormats: ClientFormatSummary[], byCategory: Map<string, ClientFormatSummary[]>, activeCategory: string, search: string): ClientFormatSummary[] {
  const q = search.trim().toLowerCase();
  if (!q) return byCategory.get(activeCategory) || [];
  const named = canonicalFormat(q);
  return allFormats.filter((f) => canonicalFormat(f.id) === named || f.id.includes(q) || f.name.toLowerCase().includes(q) || f.extension.toLowerCase().includes(q));
}

function shouldCloseOnTab(e: KeyboardEvent, popover: HTMLElement | null): boolean {
  if (!popover) return false;
  const focusables = Array.from(popover.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  if (focusables.length === 0) return true;
  return document.activeElement === (e.shiftKey ? focusables[0] : focusables.at(-1));
}

interface ViewportFrame {
  left: number;
  top: number;
  width: number;
  height: number;
  addVisualOffset: boolean;
}

function readViewportFrame(): ViewportFrame {
  const vv = window.visualViewport;
  // WebKit reports getBoundingClientRect() in visual-viewport coordinates while `position: fixed`
  // anchors to the layout viewport; Chromium and Firefox also alias `-webkit-backdrop-filter` but
  // already return layout-viewport coordinates.
  const isChromium = typeof window !== 'undefined' && 'chrome' in window;
  const supportsCss = typeof CSS !== 'undefined' && typeof CSS.supports === 'function';
  const isGecko = supportsCss && CSS.supports('-moz-appearance', 'none');
  const addVisualOffset = !isChromium && !isGecko && supportsCss && CSS.supports('-webkit-backdrop-filter', 'none');
  return {
    left: vv?.offsetLeft ?? 0,
    top: vv?.offsetTop ?? 0,
    width: vv?.width ?? window.innerWidth,
    height: vv?.height ?? window.innerHeight,
    addVisualOffset,
  };
}

function layoutRectOf(el: Element, frame: ViewportFrame): { left: number; top: number; right: number; bottom: number; width: number; height: number } {
  const r = el.getBoundingClientRect();
  const dx = frame.addVisualOffset ? frame.left : 0;
  const dy = frame.addVisualOffset ? frame.top : 0;
  return {
    left: r.left + dx,
    top: r.top + dy,
    right: r.right + dx,
    bottom: r.bottom + dy,
    width: r.width,
    height: r.height,
  };
}

function headerInset(frame: ViewportFrame): number {
  const header = document.querySelector('[data-sticky-header]');
  if (!header) return 0;
  const rect = layoutRectOf(header, frame);
  return Math.max(0, rect.bottom - frame.top);
}

interface PopoverGeometry {
  x: number;
  y: number;
  width: number;
  maxHeight: number;
  offscreen: boolean;
}

function computePopoverGeometry(trigger: HTMLElement): PopoverGeometry {
  const frame = readViewportFrame();
  const inset = headerInset(frame);
  const triggerRect = layoutRectOf(trigger, frame);

  const visTop = frame.top + inset;
  const visBottom = frame.top + frame.height - VIEWPORT_GUTTER;
  const visLeft = frame.left + VIEWPORT_GUTTER;
  const visRight = frame.left + frame.width - VIEWPORT_GUTTER;

  const availableWidth = Math.max(0, visRight - visLeft);
  const width = Math.min(PANEL_WIDTH, availableWidth);
  const x = Math.min(Math.max(triggerRect.left, visLeft), Math.max(visLeft, visRight - width));

  const belowTop = triggerRect.bottom + PANEL_GAP;
  const roomBelow = visBottom - belowTop;
  const roomAbove = triggerRect.top - PANEL_GAP - visTop;
  const placeAbove = roomBelow < PANEL_HEIGHT && roomAbove > roomBelow;

  const availableHeight = placeAbove ? roomAbove : roomBelow;
  const maxHeight = Math.max(0, Math.min(PANEL_HEIGHT, availableHeight));
  const y = placeAbove ? triggerRect.top - PANEL_GAP - maxHeight : belowTop;

  const panelHeight = maxHeight;
  const overflowTop = visTop - y;
  const overflowBottom = y + panelHeight - (frame.top + frame.height);
  const offscreen =
    panelHeight === 0
      ? triggerRect.bottom <= visTop || triggerRect.top >= frame.top + frame.height
      : overflowTop >= panelHeight || overflowBottom >= panelHeight;

  return { x, y, width, maxHeight, offscreen };
}

function observePopoverLayout(trigger: HTMLElement, popover: HTMLElement, scheduleUpdate: () => void): () => void {
  const cleanups: Array<() => void> = [];
  window.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
  window.addEventListener('resize', scheduleUpdate, { passive: true });
  cleanups.push(() => {
    window.removeEventListener('scroll', scheduleUpdate, { capture: true });
    window.removeEventListener('resize', scheduleUpdate);
  });

  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('scroll', scheduleUpdate, { passive: true });
    vv.addEventListener('resize', scheduleUpdate, { passive: true });
    cleanups.push(() => {
      vv.removeEventListener('scroll', scheduleUpdate);
      vv.removeEventListener('resize', scheduleUpdate);
    });
  }

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(scheduleUpdate);
    ro.observe(trigger);
    ro.observe(popover);
    cleanups.push(() => ro.disconnect());
  }

  if (typeof IntersectionObserver === 'function') {
    const io = new IntersectionObserver(scheduleUpdate);
    io.observe(trigger);
    cleanups.push(() => io.disconnect());
  }

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

/**
 * Keeps the popover anchored to its trigger as the page scrolls, the viewport resizes, an on-screen
 * keyboard pans the visual viewport, or surrounding rows change height. Flips above when room below
 * is insufficient, clamps inside an 8 px horizontal gutter and below the sticky header, and notifies
 * `onOffscreen` when the popover leaves the visible area wholly.
 */
function usePopoverPlacement(
  triggerRef: React.RefObject<HTMLElement | null>,
  popoverRef: React.RefObject<HTMLDialogElement | null>,
  onOffscreen: () => void
): void {
  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger || !popover) return;
    popover.style.width = `${PANEL_WIDTH}px`;
    let alive = true;
    let pending = false;

    const runUpdate = () => {
      pending = false;
      if (!alive) return;
      const geo = computePopoverGeometry(trigger);
      Object.assign(popover.style, {
        left: `${geo.x}px`,
        top: `${geo.y}px`,
        width: `${geo.width}px`,
        maxHeight: `${geo.maxHeight}px`,
      });
      if (geo.offscreen) onOffscreen();
    };

    const scheduleUpdate = () => {
      if (!alive || pending) return;
      pending = true;
      void Promise.resolve().then(runUpdate);
    };

    const stopObserving = observePopoverLayout(trigger, popover, scheduleUpdate);
    scheduleUpdate();
    return () => {
      alive = false;
      stopObserving();
    };
  }, [triggerRef, popoverRef, onOffscreen]);
}

/**
 * The format picker, as the reference converter draws it at every width: a popover anchored under its trigger with a
 * search field, a column of categories and a grid of formats, the current one filled with the primary colour. It opens
 * with the search focused, on a phone too, as the reference does.
 */
export default function FormatSelector({
  triggerRef, availableFormats, selectedFormatId, sourceFormat, onSelect, onClose, title,
}: Readonly<FormatSelectorProps>) {
  const t = useTranslations('formatSelector');
  const inputId = useId();
  const [search, setSearch] = useState('');
  const popoverRef = useRef<HTMLDialogElement>(null);

  const allFormats = useMemo(() => collapseAliases(availableFormats ?? getAllClientFormats(), (format) => format.id), [availableFormats]);
  const categoriesWithFormats = useMemo(() => groupFormatsByCategory(allFormats), [allFormats]);
  const categories = useMemo(() => sortFormatCategories(categoriesWithFormats.keys()), [categoriesWithFormats]);
  const currentFormatId = selectedFormatId ? canonicalFormat(selectedFormatId.toLowerCase()) : undefined;
  const initialCategory = useMemo(
    () => resolveInitialCategory(currentFormatId, sourceFormat, allFormats, categories),
    [currentFormatId, sourceFormat, allFormats, categories]
  );
  const [activeCategory, setActiveCategory] = useState<string>(initialCategory);

  useEffect(() => { setActiveCategory(initialCategory); }, [initialCategory]);
  useEffect(() => { document.getElementById(inputId)?.focus({ preventScroll: true }); }, [inputId]);
  usePopoverDismiss({
    isOpen: true,
    triggerRef,
    insideRefs: [popoverRef, triggerRef],
    leavesOnTab: (event) => shouldCloseOnTab(event, popoverRef.current),
    onClose,
  });
  const leaveOffscreenPopover = useCallback(() => {
    if (popoverRef.current?.contains(document.activeElement)) triggerRef.current?.focus({ preventScroll: true });
  }, [triggerRef]);
  usePopoverPlacement(triggerRef, popoverRef, leaveOffscreenPopover);

  const displayedFormats = useMemo(
    () => filterDisplayedFormats(allFormats, categoriesWithFormats, activeCategory, search),
    [search, activeCategory, allFormats, categoriesWithFormats]
  );

  const handleSelect = (formatId: string) => {
    onSelect(formatId);
    onClose();
    triggerRef.current?.focus();
  };

  const panel = (
    <dialog
      open ref={popoverRef} aria-label={title || t('defaultTitle')} className={PANEL_CLASS}
      onMouseDown={(event) => {
        // WebKit moves focus nowhere on a press, so keep it where it is; the search itself still takes a press.
        if ((event.target as HTMLElement).id !== inputId) event.preventDefault();
      }}
    >
      <FormatSelectorBody
        inputId={inputId} search={search} onSearchChange={setSearch} categories={categories}
        activeCategory={activeCategory} onSelectCategory={setActiveCategory} displayedFormats={displayedFormats}
        hasNoSupportedFormats={allFormats.length === 0}
        currentFormatId={currentFormatId}
        onChoose={handleSelect}
      />
    </dialog>
  );

  if (typeof document === 'undefined') return panel;
  return createPortal(panel, document.body);
}
