import { useRef, type PointerEvent } from 'react';
import type { SearchSheet } from './searchReturn';

interface Props {
  sheet: SearchSheet;
  resize: (height: SearchSheet) => void;
  close: () => void;
}

/** Dragging the handle resizes the sheet without stealing scroll gestures from the results. */
export function SearchSheetHandle({ sheet, resize, close }: Props) {
  const drag = useRef<{ id: number; y: number; height: number; start: number; panel: HTMLElement }>();
  const skipClick = useRef(false);
  function finish(e: PointerEvent<HTMLButtonElement>) {
    const g = drag.current;
    if (!g || g.id !== e.pointerId) return;
    drag.current = undefined;
    g.panel.style.removeProperty('--finder-extent');
    g.panel.removeAttribute('data-sliding');
    if (e.type !== 'pointerup') return;
    const dy = e.clientY - g.y;
    skipClick.current = Math.abs(dy) >= 6;
    if (!skipClick.current) return;
    const speed = dy / Math.max(1, performance.now() - g.start);
    if (dy > g.height * 0.55 || (sheet === 'half' && (dy > 84 || (speed > 0.8 && dy > 30)))) close();
    else if (dy > 43 || speed > 0.62) resize('half');
    else if (dy < -35 || speed < -0.62) resize('full');
  }
  return (
    <button
      className="finder-sheet-grab"
      type="button"
      aria-label={sheet === 'full' ? '收至半屏' : '展开至全屏'}
      aria-expanded={sheet === 'full'}
      aria-controls="finder-results"
      onClick={(e) => {
        if (!skipClick.current || e.detail === 0) resize(sheet === 'full' ? 'half' : 'full');
        skipClick.current = false;
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary || drag.current) return;
        const panel = e.currentTarget.closest<HTMLElement>('.finder-panel');
        if (!panel) return;
        skipClick.current = false;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = {
          id: e.pointerId,
          y: e.clientY,
          height: panel.getBoundingClientRect().height,
          start: performance.now(),
          panel,
        };
      }}
      onPointerMove={(e) => {
        const g = drag.current;
        if (!g || g.id !== e.pointerId) return;
        const dy = e.clientY - g.y;
        if (Math.abs(dy) < 6 && !g.panel.hasAttribute('data-sliding')) return;
        const height = Math.max(145, Math.min(window.innerHeight - 12, g.height - dy));
        g.panel.style.setProperty('--finder-extent', height + 'px');
        g.panel.dataset.sliding = 'true';
      }}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
    >
      <i />
    </button>
  );
}
