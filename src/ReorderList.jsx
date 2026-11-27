import { useEffect, useRef } from "react";

// Press-and-hold drag-to-reorder for a vertical list of rows.
//
// Hand-rolled on pointer events so one code path covers mouse and touch with no
// extra dependency. Rows opt in with a `data-rid="<id>"` attribute on the
// direct children of this container. Hold a row for HOLD_MS without moving
// more than SLOP px, then drag it; the other rows slide out of the way and
// `onMove(id, toIndex)` fires on release (toIndex = final index among the
// rows). A quick tap or a swipe never starts a drag, so scrolling and the row's
// own click keep working.
const HOLD_MS = 350;
const SLOP = 8;
const EDGE = 70;        // px from the viewport edge where auto-scroll kicks in
const SCROLL_MAX = 16;  // px per frame

export default function ReorderList({ enabled, onMove, className = "", children }) {
  const box = useRef(null);
  const onMoveRef = useRef(onMove);
  const st = useRef(null); // gesture state, null when idle
  useEffect(() => { onMoveRef.current = onMove; });

  useEffect(() => {
    const el = box.current;
    if (!el || !enabled) return undefined;

    let suppressClick = false;
    const rows = () => [...el.children].filter((c) => c.dataset && c.dataset.rid);
    const clearTimer = () => { if (st.current?.timer) { clearTimeout(st.current.timer); st.current.timer = null; } };
    const reset = () => {
      const s = st.current;
      if (!s) return;
      clearTimer();
      cancelAnimationFrame(s.raf);
      s.rowEls?.forEach((r) => { r.style.transform = ""; r.style.transition = ""; r.classList.remove("dragging", "shifting"); });
      el.classList.remove("reordering");
      if (s.captured) { try { el.releasePointerCapture(s.pointerId); } catch { /* already released */ } }
      st.current = null;
    };

    // Where would the dragged row land? Compare the pointer to the other rows'
    // midpoints, measured in page coordinates so auto-scroll doesn't skew it.
    const layout = (s) => {
      const pageY = s.lastY + window.scrollY;
      const dy = pageY - s.startPageY;
      s.dragEl.style.transform = `translateY(${dy}px)`;
      // Final index = how many OTHER rows have their midpoint above the pointer.
      let target = 0;
      s.rects.forEach((r, i) => { if (i !== s.from && pageY > r.mid) target++; });
      s.target = target;
      const h = s.rects[s.from].height;
      s.rowEls.forEach((r, i) => {
        if (i === s.from) return;
        let shift = 0;
        if (target > s.from) { if (i > s.from && i <= target) shift = -h; }   // rows it jumped over move up
        else if (target < s.from) { if (i >= target && i < s.from) shift = h; } // rows it jumped over move down
        r.style.transform = shift ? `translateY(${shift}px)` : "";
      });
    };

    const autoScroll = () => {
      const s = st.current;
      if (!s || !s.active) return;
      const vh = window.innerHeight;
      let v = 0;
      if (s.lastY < EDGE) v = -SCROLL_MAX * (1 - s.lastY / EDGE);
      else if (s.lastY > vh - EDGE) v = SCROLL_MAX * (1 - (vh - s.lastY) / EDGE);
      if (v) { window.scrollBy(0, v); layout(s); }
      s.raf = requestAnimationFrame(autoScroll);
    };

    const activate = () => {
      const s = st.current;
      if (!s) return;
      s.timer = null;
      const rowEls = rows();
      const from = rowEls.indexOf(s.row);
      if (from < 0 || rowEls.length < 2) { reset(); return; }
      s.active = true;
      s.rowEls = rowEls;
      s.from = from;
      s.dragEl = s.row;
      s.rects = rowEls.map((r) => {
        const b = r.getBoundingClientRect();
        const top = b.top + window.scrollY;
        return { top, height: b.height, mid: top + b.height / 2 };
      });
      s.startPageY = s.lastY + window.scrollY;
      s.target = from;
      try { el.setPointerCapture(s.pointerId); s.captured = true; } catch { /* some browsers refuse; moves still arrive */ }
      el.classList.add("reordering");
      rowEls.forEach((r) => { if (r !== s.dragEl) { r.classList.add("shifting"); } });
      s.dragEl.classList.add("dragging");
      if (navigator.vibrate) { try { navigator.vibrate(12); } catch { /* ignore */ } }
      layout(s);
      s.raf = requestAnimationFrame(autoScroll);
    };

    const onDown = (e) => {
      if (st.current) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const row = e.target.closest?.("[data-rid]");
      if (!row || row.parentElement !== el) return;
      // Leave real controls alone (checkbox etc.); the row body is the grip.
      if (e.target.closest("input, textarea, select, a")) return;
      st.current = {
        row, pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, lastY: e.clientY,
        active: false, timer: setTimeout(activate, HOLD_MS), raf: 0,
      };
    };
    const onMovePtr = (e) => {
      const s = st.current;
      if (!s || e.pointerId !== s.pointerId) return;
      s.lastY = e.clientY;
      if (!s.active) {
        // moved before the hold elapsed → it's a scroll or a swipe, not a drag
        if (Math.hypot(e.clientX - s.startX, e.clientY - s.startY) > SLOP) reset();
        return;
      }
      e.preventDefault();
      layout(s);
    };
    const finish = (commit) => {
      const s = st.current;
      if (!s) return;
      const wasActive = s.active;
      const id = s.row.dataset.rid;
      const from = s.from;
      const target = s.target;
      reset();
      if (wasActive) {
        // The click that follows a drag must not open the row's drawer.
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 60);
        if (commit && target !== from) onMoveRef.current?.(id, target);
      }
    };
    const onUp = (e) => { if (st.current && e.pointerId === st.current.pointerId) finish(true); };
    const onCancel = (e) => { if (st.current && e.pointerId === st.current.pointerId) finish(false); };
    const onClickCapture = (e) => { if (suppressClick) { e.stopPropagation(); e.preventDefault(); suppressClick = false; } };
    // Once dragging, the page must not scroll under the finger (touch) and a
    // long-press must not pop the OS context menu / text selection.
    const onTouchMove = (e) => { if (st.current?.active && e.cancelable) e.preventDefault(); };
    const onCtx = (e) => { if (st.current) e.preventDefault(); };
    const onKey = (e) => { if (e.key === "Escape" && st.current?.active) finish(false); };

    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMovePtr);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onCancel);
    el.addEventListener("click", onClickCapture, true);
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("contextmenu", onCtx);
    window.addEventListener("keydown", onKey);
    return () => {
      reset();
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMovePtr);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onCancel);
      el.removeEventListener("click", onClickCapture, true);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("contextmenu", onCtx);
      window.removeEventListener("keydown", onKey);
    };
  }, [enabled]);

  return <div ref={box} className={`${className}${enabled ? " reorderable" : ""}`}>{children}</div>;
}
