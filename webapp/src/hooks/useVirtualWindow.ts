import { RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

export const MAX_PHYSICAL_HEIGHT = 10_000_000;
const MAX_MEASURED_SIZES = 2_000;

interface SparseDeltaEntry {
  index: number;
  cumDelta: number;
}

interface SparseDynamicModel {
  readonly count: number;
  readonly estimateSize: number;
  readonly entries: readonly SparseDeltaEntry[];
  readonly totalSize: number;
  offsetAt(index: number): number;
  indexAt(offset: number): number;
}

function createSparseDynamicModel(
  count: number,
  estimateSize: number,
  sizes: ReadonlyMap<number, number>,
): SparseDynamicModel {
  const measured: Array<{ index: number; delta: number }> = [];
  sizes.forEach((height, index) => {
    if (index >= 0 && index < count) {
      const delta = height - estimateSize;
      if (delta !== 0) measured.push({ index, delta });
    }
  });
  measured.sort((a, b) => a.index - b.index);
  const entries: SparseDeltaEntry[] = [];
  let runningDelta = 0;
  for (let i = 0; i < measured.length; i += 1) {
    runningDelta += measured[i].delta;
    entries.push({ index: measured[i].index, cumDelta: runningDelta });
  }

  const offsetAt = (index: number): number => {
    const clamped = Math.max(0, Math.min(count, index));
    if (entries.length === 0) return clamped * estimateSize;
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (entries[mid].index < clamped) low = mid + 1;
      else high = mid;
    }
    const delta = low > 0 ? entries[low - 1].cumDelta : 0;
    return clamped * estimateSize + delta;
  };

  const indexAt = (offset: number): number => {
    if (count <= 0 || offset <= 0) return 0;
    if (entries.length === 0) {
      return estimateSize > 0 ? Math.min(count - 1, Math.floor(offset / estimateSize)) : 0;
    }
    let low = 0;
    let high = count;
    while (low < high) {
      const mid = Math.floor((low + high + 1) / 2);
      if (offsetAt(mid) <= offset) low = mid;
      else high = mid - 1;
    }
    return Math.min(low, count - 1);
  };

  return {
    count,
    estimateSize,
    entries,
    totalSize: count * estimateSize + runningDelta,
    offsetAt,
    indexAt,
  };
}

export function findScrollParent(element: HTMLElement): HTMLElement | Window {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return window;
}

export function indexAtOffset(offsets: readonly number[], offset: number): number {
  let low = 0;
  let high = offsets.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (offsets[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return Math.min(low, Math.max(0, offsets.length - 2));
}

function createVirtualOffsets(
  count: number,
  offsetAt: (index: number) => number,
  totalSize: number,
  compressed: boolean,
  start: number,
  end: number,
  topSpacer: number,
): readonly number[] {
  const length = count + 1;
  const startLogical = offsetAt(start);
  const renderedHeight = offsetAt(end) - startLogical;
  const bottomStart = Math.min(totalSize, topSpacer + renderedHeight);
  const target: number[] = [];
  return new Proxy(target, {
    get(_t, prop) {
      if (prop === "length") return length;
      if (typeof prop === "string") {
        const index = Number(prop);
        if (Number.isInteger(index) && index >= 0 && index <= count) {
          if (!compressed) return offsetAt(index);
          if (index >= start && index <= end) return topSpacer + (offsetAt(index) - startLogical);
          if (count <= 0) return 0;
          if (index < start) return start > 0 ? Math.round((index / start) * topSpacer) : 0;
          const remaining = count - end;
          return remaining > 0
            ? bottomStart + Math.round(((index - end) / remaining) * (totalSize - bottomStart))
            : totalSize;
        }
      }
      return Reflect.get(_t, prop);
    },
  });
}

/** Uses the existing page scroller, not a nested scroll area. Measurements are
 * cached in a bounded sparse map; both fixed and dynamic lists use O(log M)
 * offset math with scroll-rail compression so 1M+ rows never allocate O(N)
 * prefix arrays or exceed browser CSS height limits. */
export function useVirtualWindow(
  ref: RefObject<HTMLDivElement | null>,
  count: number,
  estimateSize: number,
  dynamic = false,
  resetKey: unknown = count,
) {
  const [revision, setRevision] = useState(0);
  const [viewport, setViewport] = useState({ top: 0, height: 600, width: 0, overscan: 2 });
  const measurementWidth = dynamic ? viewport.width : 0;
  // Layout keys intentionally invalidate this mutable measurement cache.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const sizes = useMemo(() => new Map<number, number>(), [resetKey, estimateSize, measurementWidth]);

  const dynamicModel = useMemo(() => {
    if (!dynamic) return null;
    return createSparseDynamicModel(count, estimateSize, sizes);
    // ResizeObserver mutates sizes; revision invalidates the sparse prefix deltas.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count, dynamic, estimateSize, revision, sizes]);

  const offsetAt = useCallback(
    (index: number) => (dynamicModel ? dynamicModel.offsetAt(index) : Math.max(0, Math.min(count, index)) * estimateSize),
    [count, dynamicModel, estimateSize],
  );

  const logicalTotalSize = dynamicModel ? dynamicModel.totalSize : count * estimateSize;
  const compressed = logicalTotalSize > MAX_PHYSICAL_HEIGHT;
  const totalSize = compressed ? MAX_PHYSICAL_HEIGHT : logicalTotalSize;
  const maxPhysicalScroll = Math.max(1, totalSize - viewport.height);
  const maxLogicalScroll = Math.max(0, logicalTotalSize - viewport.height);

  let start = 0;
  let end = 0;
  let topSpacer = 0;
  if (count > 0 && estimateSize > 0) {
    const physicalTop = Math.max(0, viewport.top);
    const logicalTop = compressed
      ? Math.min(1, physicalTop / maxPhysicalScroll) * maxLogicalScroll
      : physicalTop;
    const firstVisible = dynamicModel
      ? dynamicModel.indexAt(logicalTop)
      : Math.min(count - 1, Math.max(0, Math.floor(logicalTop / estimateSize)));
    start = Math.max(0, firstVisible - viewport.overscan);
    const logicalBottom = logicalTop + viewport.height;
    const bottomIndex = dynamicModel
      ? dynamicModel.indexAt(logicalBottom)
      : Math.min(count - 1, Math.max(0, Math.floor(logicalBottom / estimateSize)));
    const visibleEnd = offsetAt(bottomIndex) === logicalBottom ? bottomIndex : bottomIndex + 1;
    end = Math.min(count, visibleEnd + viewport.overscan);
    if (compressed) {
      const renderedHeight = offsetAt(end) - offsetAt(start);
      const subOffset = logicalTop - offsetAt(start);
      topSpacer = Math.max(0, Math.min(Math.max(0, totalSize - renderedHeight), Math.round(physicalTop - subOffset)));
    } else {
      topSpacer = offsetAt(start);
    }
  }

  const offsets = useMemo(
    () => createVirtualOffsets(count, offsetAt, totalSize, compressed, start, end, topSpacer),
    [compressed, count, end, offsetAt, start, topSpacer, totalSize],
  );

  const anchor = useRef<{ index: number; model: SparseDynamicModel; sizes: Map<number, number> } | null>(null);
  useLayoutEffect(() => {
    if (!dynamic || !dynamicModel) return;
    const previous = anchor.current;
    let correction = 0;
    // Only size corrections above the anchor should move the scroll position.
    if (previous && previous.sizes === sizes && previous.model !== dynamicModel) {
      const logicalCorrection = dynamicModel.offsetAt(previous.index) - previous.model.offsetAt(previous.index);
      if (logicalCorrection && ref.current && viewport.top > 0) {
        correction = compressed && maxLogicalScroll > 0
          ? Math.round((logicalCorrection / maxLogicalScroll) * maxPhysicalScroll)
          : logicalCorrection;
        if (correction) {
          const parent = findScrollParent(ref.current);
          if (parent instanceof HTMLElement) parent.scrollTop += correction;
          else window.scrollTo({ top: window.scrollY + correction });
          setViewport((old) => ({ ...old, top: old.top + correction }));
        }
      }
    }
    const nextPhysicalTop = Math.max(0, viewport.top + correction);
    const nextLogicalTop = compressed
      ? Math.min(1, nextPhysicalTop / maxPhysicalScroll) * maxLogicalScroll
      : nextPhysicalTop;
    anchor.current = { index: dynamicModel.indexAt(nextLogicalTop), model: dynamicModel, sizes };
  }, [compressed, dynamic, dynamicModel, maxLogicalScroll, maxPhysicalScroll, ref, sizes, viewport.top]);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const parent = findScrollParent(element);
    let frame = 0;
    let previousTop = 0;
    const update = () => {
      frame = 0;
      const rect = element.getBoundingClientRect();
      const parentRect = parent instanceof HTMLElement ? parent.getBoundingClientRect() : null;
      const top = (parentRect ? parentRect.top + (parent as HTMLElement).clientTop : 0) - rect.top;
      const height = parent instanceof HTMLElement ? parent.clientHeight : window.innerHeight;
      const width = element.clientWidth;
      const overscan = Math.abs(top - previousTop) > estimateSize ? 3 : 2;
      previousTop = top;
      setViewport((old) => old.top === top && old.height === height &&
        old.width === width && old.overscan === overscan ? old : { top, height, width, overscan });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(element);
    if (parent instanceof HTMLElement) observer?.observe(parent);
    parent.addEventListener("scroll", schedule, { passive: true });
    parent.addEventListener("musicdeck:scroll-restored", update);
    window.addEventListener("resize", schedule);
    update();
    element.dispatchEvent(new Event("musicdeck:view-layout", { bubbles: true }));
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      parent.removeEventListener("scroll", schedule);
      parent.removeEventListener("musicdeck:scroll-restored", update);
      window.removeEventListener("resize", schedule);
    };
  }, [ref, estimateSize, dynamic, sizes]);

  const measure = useCallback((index: number, height: number) => {
    if (!dynamic || height <= 0 || sizes.get(index) === height) return;
    if (sizes.has(index)) sizes.delete(index);
    sizes.set(index, height);
    if (sizes.size > MAX_MEASURED_SIZES) {
      const oldest = sizes.keys().next().value;
      if (oldest !== undefined) sizes.delete(oldest);
    }
    setRevision((value) => value + 1);
  }, [dynamic, sizes]);

  const scrollToIndex = useCallback((index: number) => {
    const element = ref.current;
    if (!element) return;
    const parent = findScrollParent(element);
    const rect = element.getBoundingClientRect();
    const parentTop = parent instanceof HTMLElement ? parent.getBoundingClientRect().top + parent.clientTop : 0;
    const clampedIndex = Math.max(0, Math.min(count, index));
    const logicalTarget = offsetAt(clampedIndex);
    const targetOffset = compressed
      ? (maxLogicalScroll > 0 ? Math.round((Math.min(maxLogicalScroll, logicalTarget) / maxLogicalScroll) * maxPhysicalScroll) : 0)
      : logicalTarget;
    const delta = rect.top - parentTop + targetOffset;
    if (parent instanceof HTMLElement) parent.scrollTop += delta;
    else window.scrollTo({ top: window.scrollY + delta });
    parent.dispatchEvent(new Event("scroll"));
  }, [compressed, count, maxLogicalScroll, maxPhysicalScroll, offsetAt, ref]);

  return { start, end, offsets, totalSize, width: viewport.width, measure, scrollToIndex };
}
