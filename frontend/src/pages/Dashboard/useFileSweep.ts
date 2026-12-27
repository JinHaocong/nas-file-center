import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react';
import type { DirectoryItem } from '../../types';

interface Sweep {
  id: number;
  stage: HTMLUListElement;
  viewport: HTMLElement;
  startX: number;
  startY: number;
  scroll: number;
  x: number;
  y: number;
  screenY: number;
  touch: boolean;
  add: boolean;
  toggle: boolean;
  active: boolean;
  startIndex: number;
  anchor?: string;
  initial: Set<string>;
  current: Set<string>;
  box?: HTMLDivElement;
  frame?: number;
}

/** Mouse draws a rectangle. On touch devices only the check gutter captures the swipe. */
export function useFileSweep(
  entries: DirectoryItem[],
  selected: ReadonlyMap<string, DirectoryItem>,
  disabled: boolean,
  onCheck: (rows: DirectoryItem[], on: boolean) => void,
  onAnchor: (path?: string) => void
) {
  const pending = useRef<Sweep>();
  const suppress = useRef(false);
  function clean() {
    const d = pending.current;
    if (!d) return;
    pending.current = undefined;
    if (d.frame !== undefined) cancelAnimationFrame(d.frame);
    if (d.stage.hasPointerCapture?.(d.id)) d.stage.releasePointerCapture(d.id);
    d.box?.remove();
    delete d.stage.dataset.sweeping;
  }
  useEffect(() => {
    const cancel = () => clean();
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('blur', cancel);
      clean();
    };
  }, [entries, disabled]);
  function start(e: PointerEvent<HTMLUListElement>) {
    suppress.current = false;
    if (e.button !== 0 || !e.isPrimary || disabled) return;
    if (pending.current) clean();
    const stage = e.currentTarget,
      hit = (e.target as Element).closest<HTMLElement>('[data-sweep-index]');
    const touch = e.pointerType !== 'mouse';
    if (hit && !hit.hasAttribute('data-eligible')) return;
    if (touch && (!(e.target as Element).closest('input,.paper-sweep-grip') || !hit?.hasAttribute('data-eligible')))
      return;
    const startIndex = hit ? parseInt(hit.dataset.sweepIndex!, 10) : -1;
    const list = stage.closest<HTMLElement>('.nfc-file-workspace-list-scroll');
    if (!list) return;
    const viewport = list.scrollHeight > list.clientHeight ? list : stage.closest<HTMLElement>('main') || list;
    const initial = new Set(selected.keys());
    pending.current = {
      stage,
      id: e.pointerId,
      viewport,
      scroll: viewport.scrollTop,
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      screenY: e.clientY,
      touch,
      active: false,
      startIndex,
      initial,
      current: new Set(initial),
      add: e.shiftKey,
      toggle: e.metaKey || e.ctrlKey,
    };
  }
  function write(d: Sweep, desired: Set<string>) {
    const add = entries.filter((f) => f.type === 'file' && desired.has(f.path) && !d.current.has(f.path));
    const remove = entries.filter((f) => f.type === 'file' && !desired.has(f.path) && d.current.has(f.path));
    if (add.length) onCheck(add, true);
    if (remove.length) onCheck(remove, false);
    d.current = desired;
  }
  function update(d: Sweep) {
    const frame = d.viewport.getBoundingClientRect(),
      list = d.stage.getBoundingClientRect();
    const originY = d.startY + d.scroll - d.viewport.scrollTop;
    const left = Math.min(d.startX, d.x),
      right = Math.max(d.startX, d.x);
    const top = Math.min(originY, d.y),
      bottom = Math.max(originY, d.y);
    const visibleTop = Math.max(top, list.top, frame.top),
      visibleBottom = Math.min(bottom, frame.bottom, list.bottom);
    const eligible = Array.from(d.stage.querySelectorAll<HTMLElement>('li[data-eligible]'));
    const next = new Set(d.initial);
    if (d.touch) {
      const start = entries[d.startIndex];
      if (!start) return;
      const nearest = eligible.reduce(
        (prev, row) => {
          const r = row.getBoundingClientRect(),
            score = Math.hypot(Math.max(0, r.left - d.x, d.x - r.right), Math.max(0, r.top - d.y, d.y - r.bottom));
          return score < prev.score ? { score, index: parseInt(row.dataset.sweepIndex!, 10) } : prev;
        },
        { score: Infinity, index: d.startIndex }
      );
      d.anchor = entries[nearest.index]?.path;
      for (const f of entries.slice(Math.min(nearest.index, d.startIndex), Math.max(nearest.index, d.startIndex) + 1)) {
        if (f.type !== 'file') continue;
        if (d.initial.has(start.path)) next.delete(f.path);
        else next.add(f.path);
      }
    } else {
      const x0 = Math.max(left, list.left),
        x1 = Math.min(right, list.right);
      if (d.box)
        Object.assign(d.box.style, {
          left: `${x0}px`,
          top: `${visibleTop}px`,
          width: `${Math.max(1, x1 - x0)}px`,
          height: `${Math.max(0, visibleBottom - visibleTop)}px`,
        });
      d.anchor = undefined;
      for (const row of eligible) {
        const r = row.getBoundingClientRect(),
          entry = entries[parseInt(row.dataset.sweepIndex!, 10)];
        const inside = r.top < bottom && r.bottom > top && r.left <= right && r.right >= left;
        if (inside && (d.y >= originY || !d.anchor)) d.anchor = entry.path;
        const include = inside
          ? !d.toggle || !d.initial.has(entry.path)
          : (d.toggle || d.add) && d.initial.has(entry.path);
        if (include) next.add(entry.path);
        else next.delete(entry.path);
      }
    }
    write(d, next);
  }
  function autoScroll(d: Sweep) {
    if (!d.active || pending.current !== d) return;
    const box = d.viewport.getBoundingClientRect(),
      delta = d.screenY < box.top + 24 ? -9 : d.screenY > box.bottom - 24 ? 9 : 0;
    if (delta) {
      const start = d.viewport.scrollTop;
      d.viewport.scrollTop += delta;
      if (start !== d.viewport.scrollTop) update(d);
    }
    d.frame = requestAnimationFrame(() => autoScroll(d));
  }
  function move(e: PointerEvent<HTMLUListElement>) {
    const d = pending.current;
    if (!d || e.pointerId !== d.id) return;
    if (e.pointerType === 'mouse' && e.buttons === 0) return clean();
    d.x = e.clientX;
    d.screenY = d.y = e.clientY;
    if (!d.active) {
      if (Math.hypot(d.x - d.startX, d.y - d.startY) < 7) return;
      if (!d.stage.isConnected || !d.stage.setPointerCapture) return clean();
      d.active = true;
      d.stage.dataset.sweeping = 'true';
      d.stage.setPointerCapture(e.pointerId);
      if (!d.touch) {
        d.box = document.createElement('div');
        d.box.className = 'paper-marquee';
        document.body.append(d.box);
      }
      autoScroll(d);
    }
    update(d);
  }
  function end(e: PointerEvent<HTMLUListElement>) {
    const d = pending.current;
    if (!d || d.id !== e.pointerId) return;
    if (e.type === 'lostpointercapture' && d.active && e.target !== d.stage && d.stage.hasPointerCapture(d.id)) return;
    if (d.active) {
      suppress.current = true;
      if (e.type === 'pointercancel') write(d, d.initial);
      else if (e.type === 'pointerup') {
        d.x = e.clientX;
        d.y = e.clientY;
        update(d);
        onAnchor(d.anchor);
      }
    }
    clean();
  }
  return {
    onPointerDown: start,
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onLostPointerCapture: end,
    onClickCapture: (e: MouseEvent) => {
      if (suppress.current && e.detail) {
        e.stopPropagation();
        e.preventDefault();
        suppress.current = false;
      }
    },
  };
}
