import { useEffect, useRef } from "react";
import { clampSidebarWidth } from "../../utils/sidebarLayout";

const KEYBOARD_STEP = 16;

export default function SidebarResizeHandle({ side, label, controls, width, otherWidth, min, max, onPreview, onCommit }) {
  const drag = useRef(null);
  const direction = side === "library" ? 1 : -1;

  useEffect(() => () => {
    if (drag.current) onPreview(null);
  }, [onPreview]);

  function start(event) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, start: width, width, otherWidth, min, max };
    onPreview({ side, width, otherWidth });
  }

  function move(event) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    const next = clampSidebarWidth(active.start + direction * (event.clientX - active.x), active);
    if (next === active.width) return;
    active.width = next;
    onPreview({ side, width: next, otherWidth: active.otherWidth });
  }

  function stop(event, commit) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    drag.current = null;
    onPreview(null);
    if (commit && active.width !== active.start) onCommit(side, active.width);
  }

  function onKeyDown(event) {
    if (drag.current) return;
    let next;
    if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    else if (event.key === "ArrowLeft") next = width - direction * KEYBOARD_STEP;
    else if (event.key === "ArrowRight") next = width + direction * KEYBOARD_STEP;
    else return;
    event.preventDefault();
    next = clampSidebarWidth(next, { min, max });
    if (next !== width) onCommit(side, next);
  }

  return <div className={`sidebar-resize sidebar-resize--${side}`} role="separator" tabIndex={0}
    aria-label={label} aria-controls={controls} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-valuetext={`${width} pixels`}
    onPointerDown={start} onPointerMove={move} onPointerUp={event => stop(event, true)}
    onPointerCancel={event => stop(event, false)} onLostPointerCapture={event => stop(event, false)}
    onKeyDown={onKeyDown} />;
}
