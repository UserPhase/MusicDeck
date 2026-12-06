import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Measure = () => void;
const listeners = new Map<Element, Set<Measure>>();
let resizeObserver: ResizeObserver | undefined;

function observeSize(elements: HTMLElement[], measure: Measure) {
  if (typeof ResizeObserver !== "function") return;
  resizeObserver ??= new ResizeObserver((entries) => {
    const pending = new Set(entries.flatMap(({ target }) => [...(listeners.get(target) ?? [])]));
    for (const update of pending) update();
  });
  for (const element of elements) {
    if (!listeners.has(element)) {
      listeners.set(element, new Set());
      resizeObserver.observe(element);
    }
    listeners.get(element)?.add(measure);
  }
  return () => {
    for (const element of elements) {
      const callbacks = listeners.get(element);
      callbacks?.delete(measure);
      if (callbacks?.size === 0) {
        resizeObserver?.unobserve(element);
        listeners.delete(element);
      }
    }
  };
}

const px = (value: string) => Number.parseFloat(value) || 0;
const margins = (style: CSSStyleDeclaration) => px(style.marginLeft) + px(style.marginRight);
const bordersAndPadding = (style: CSSStyleDeclaration) =>
  px(style.borderLeftWidth) + px(style.borderRightWidth) + px(style.paddingLeft) + px(style.paddingRight);

function inlineItems(parent: HTMLElement, keep?: HTMLElement) {
  return [...parent.children].filter((child): child is HTMLElement => {
    if (!(child instanceof HTMLElement)) return false;
    if (child === keep) return true;
    const { display, position } = getComputedStyle(child);
    return display !== "none" && position !== "absolute" && position !== "fixed";
  });
}

function outerWidth(element: HTMLElement) {
  return element.getBoundingClientRect().width + margins(getComputedStyle(element));
}

function availableWidth(row: HTMLElement, frame: HTMLElement | null) {
  const rowStyle = getComputedStyle(row);
  if (!frame) return row.getBoundingClientRect().width - bordersAndPadding(rowStyle);

  // The footer metadata only grows to fit its contents. Measure the room left
  // beside the cover and Like button so the badge can return after widening.
  const frameStyle = getComputedStyle(frame);
  const items = inlineItems(frame);
  const lane = items.find(item => item.contains(row));
  if (!lane) return 0;
  const laneStyle = getComputedStyle(lane);
  const neighbors = items.filter(item => item !== lane).reduce((sum, item) => sum + outerWidth(item), 0);
  return frame.getBoundingClientRect().width - bordersAndPadding(frameStyle) - neighbors
    - px(frameStyle.columnGap) * (items.length - 1) - margins(laneStyle) - bordersAndPadding(laneStyle)
    - margins(rowStyle) - bordersAndPadding(rowStyle);
}

export default function OptionalTitleBadge({ children }: { children: ReactNode }) {
  const badgeRef = useRef<HTMLSpanElement>(null);
  const [hidden, setHidden] = useState(false);

  useLayoutEffect(() => {
    const badge = badgeRef.current;
    const row = badge?.parentElement;
    const title = row?.querySelector<HTMLElement>("[data-title-fit-text]");
    if (!badge || !row || !title) return;
    const frame = row.closest<HTMLElement>("[data-title-fit-frame]");
    const range = document.createRange();
    range.selectNodeContents(title);

    const measure = () => {
      const available = availableWidth(row, frame);
      if (available <= 0) return;
      const items = inlineItems(row, badge);
      const titleWidth = range.getBoundingClientRect?.().width ?? title.scrollWidth;
      const titleStyle = getComputedStyle(title);
      const total = items.filter(item => item !== title).reduce((sum, item) => sum + outerWidth(item), 0)
        + titleWidth + bordersAndPadding(titleStyle) + margins(titleStyle)
        + px(getComputedStyle(row).columnGap) * (items.length - 1);
      setHidden(total > available + 0.5);
    };

    measure();
    return observeSize([row, title, badge, ...(frame ? [frame] : [])], measure);
  }, [children]);

  return <span ref={badgeRef} className="optional-title-badge" data-title-badge-hidden={hidden || undefined}
    aria-hidden={hidden || undefined} inert={hidden || undefined}>{children}</span>;
}
