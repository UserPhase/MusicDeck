import { useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "../../styles/shelf-carousel.css";

type Props = {
  children: ReactNode;
  className?: string;
  as?: "div" | "ul";
  label?: string;
  role?: "list";
  artworkSelector?: string;
  layout?: "cards" | "custom";
  controls?: boolean;
};

const EDGE_TOLERANCE = 2;
const INITIAL_EDGES = { left: false, right: false };

export default function ShelfCarousel({
  children, className = "", as: Viewport = "div", label, role, artworkSelector,
  layout = "cards", controls = true,
}: Props) {
  const viewportId = useId();
  const frame = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement | HTMLUListElement | null>(null);
  const setViewport = useCallback((node: HTMLDivElement | HTMLUListElement | null) => {
    viewport.current = node;
  }, []);
  const previous = useRef<HTMLButtonElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const edges = useRef(INITIAL_EDGES);
  const restoreFocus = useRef(false);
  const [available, setAvailable] = useState(INITIAL_EDGES);

  useLayoutEffect(() => {
    const element = viewport.current;
    const container = frame.current;
    if (!element || !container || !controls) return;
    let pendingFrame = 0;
    let artwork: Element | null = null;

    function syncEdges() {
      if (!element) return;
      const { scrollLeft, clientWidth, scrollWidth } = element;
      const left = scrollLeft > EDGE_TOLERANCE;
      const right = clientWidth > 0 && scrollLeft + clientWidth < scrollWidth - EDGE_TOLERANCE;
      if (left === edges.current.left && right === edges.current.right) return;
      restoreFocus.current ||= (!left && document.activeElement === previous.current)
        || (!right && document.activeElement === next.current);
      edges.current = { left, right };
      setAvailable(edges.current);
    }

    function measure() {
      pendingFrame = 0;
      if (!element || !container) return;
      const cover = artworkSelector ? element.querySelector(artworkSelector) : null;
      if (cover !== artwork) {
        if (artwork) resize?.unobserve(artwork);
        if (cover) resize?.observe(cover);
        artwork = cover;
      }
      if (artwork) {
        const bounds = artwork.getBoundingClientRect();
        container.style.setProperty("--shelf-arrow-y", `${bounds.top - container.getBoundingClientRect().top + bounds.height / 2}px`);
      } else {
        container.style.removeProperty("--shelf-arrow-y");
      }
      syncEdges();
    }

    function scheduleMeasure() {
      if (!pendingFrame) pendingFrame = window.requestAnimationFrame(measure);
    }

    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleMeasure);
    resize?.observe(element);
    const mutations = new MutationObserver(scheduleMeasure);
    mutations.observe(element, { childList: true, subtree: true, characterData: true });
    element.addEventListener("scroll", syncEdges, { passive: true });
    window.addEventListener("resize", scheduleMeasure);
    measure();
    return () => {
      resize?.disconnect();
      mutations.disconnect();
      element.removeEventListener("scroll", syncEdges);
      window.removeEventListener("resize", scheduleMeasure);
      window.cancelAnimationFrame(pendingFrame);
    };
  }, [Viewport, artworkSelector, controls]);

  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    (previous.current ?? next.current ?? viewport.current)?.focus({ preventScroll: true });
  }, [available]);

  function page(direction: -1 | 1) {
    const element = viewport.current;
    if (!element) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    element.scrollBy({ left: Math.round(element.clientWidth * 0.8) * direction, behavior: reduceMotion ? "instant" : "smooth" });
  }

  return <div ref={frame} className={`shelf-carousel shelf-carousel--${layout}`}
    data-can-scroll-left={controls && available.left ? "" : undefined}
    data-can-scroll-right={controls && available.right ? "" : undefined}>
    {controls && available.left && <button ref={previous} type="button" className="shelf-carousel__arrow shelf-carousel__arrow--left"
      aria-controls={viewportId} aria-label={label ? `Scroll ${label} left` : "Scroll left"} onClick={() => page(-1)}>
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m12 5-5 5 5 5" />
      </svg>
    </button>}
    {controls && available.right && <button ref={next} type="button" className="shelf-carousel__arrow shelf-carousel__arrow--right"
      aria-controls={viewportId} aria-label={label ? `Scroll ${label} right` : "Scroll right"} onClick={() => page(1)}>
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m8 5 5 5-5 5" />
      </svg>
    </button>}
    <Viewport ref={setViewport} id={viewportId}
      className={`shelf-carousel__viewport${controls ? "" : " shelf-carousel__viewport--placeholder"} ${className}`}
      role={role ?? (Viewport === "div" && label ? "group" : undefined)} aria-label={label} tabIndex={controls ? -1 : undefined}>
      {children}
    </Viewport>
  </div>;
}
