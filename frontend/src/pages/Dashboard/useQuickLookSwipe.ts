import { useLayoutEffect, useRef, useState, type PointerEvent, type WheelEvent } from 'react';

type Point = { x: number; y: number };
type Transform = Point & { scale: number };
interface Gesture {
  start: Point;
  base: Transform;
  box: DOMRect;
  canSwipe: boolean;
  startedAt: number;
  axis?: 'x' | 'y';
  pinch?: { center: Point; distance: number };
}
interface Options {
  path: string | null;
  reference?: string;
  motion: boolean;
  previous: boolean;
  next: boolean;
  onStep: (direction: -1 | 1) => void;
  onDismiss: () => void;
}
const identity: Transform = { scale: 1, x: 0, y: 0 };
const point = (e: PointerEvent) => ({ x: e.clientX, y: e.clientY });
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** Zoom and pan are fractions of the pane, shared by both images. Never alter the source URL. */
export function useQuickLookSwipe({ path, reference, motion, previous, next, onStep, onDismiss }: Options) {
  const surface = useRef<HTMLDivElement>(null);
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture>();
  const tap = useRef<{ at: Point; time: number }>();
  const slide = useRef<Animation>();
  const zoomTracks = useRef<Animation[]>([]);
  const value = useRef(identity);
  const [percent, setPercent] = useState(100);

  function zoom(scale: number, x = value.current.x, y = value.current.y) {
    scale = clamp(scale, 1, 4);
    const limit = (scale - 1) / 2;
    value.current = { scale, x: clamp(x, -limit, limit), y: clamp(y, -limit, limit) };
    const style = surface.current?.style;
    style?.setProperty(
      '--look-transform',
      `translate(${value.current.x * 100}%, ${value.current.y * 100}%) scale(${scale})`
    );
    setPercent(Math.round(scale * 100));
  }
  /** Keep the tapped feature under the same finger in both panes throughout the zoom. */
  function zoomAt(p: Point, box: DOMRect) {
    const area = surface.current;
    const before = area?.style.getPropertyValue('--look-transform') || 'translate(0%, 0%) scale(1)';
    const scale = value.current.scale > 1 ? 1 : 2;
    zoom(scale, (0.5 - (p.x - box.left) / box.width) * (scale - 1), (0.5 - (p.y - box.top) / box.height) * (scale - 1));
    if (!motion || !area?.querySelectorAll) return;
    const after = area.style.getPropertyValue('--look-transform');
    const images = area.querySelectorAll<HTMLElement>('[data-frame=current] img,.paper-look-peek');
    zoomTracks.current = [...images]
      .filter((image) => !!image.animate)
      .map((image) =>
        image.animate([{ transform: before }, { transform: after }], {
          duration: 325,
          easing: 'cubic-bezier(.21,.78,.2,1.035)',
        })
      );
  }
  function releaseDrag(animate = true) {
    const area = surface.current,
      panel = area?.closest<HTMLElement>('.paper-look');
    if (!area || !panel) return;
    delete area.dataset.swiping;
    const layer = document.querySelector<HTMLElement>('.nfc-quicklook-overlay');
    if (panel.style.transform) {
      if (animate && motion)
        panel.animate(
          [
            { transform: panel.style.transform, borderRadius: panel.style.borderRadius, opacity: panel.style.opacity },
            { transform: 'none', borderRadius: '0', opacity: 1 },
          ],
          { duration: 365, easing: 'cubic-bezier(.19,.78,.22,1.09)' }
        );
      panel.style.removeProperty('transform');
      panel.style.removeProperty('border-radius');
      panel.style.removeProperty('opacity');
    }
    if (layer?.style.opacity) {
      if (animate && motion) layer.animate([{ opacity: layer.style.opacity }, { opacity: 1 }], { duration: 225 });
      layer.style.removeProperty('opacity');
    }
  }
  function reset() {
    zoomTracks.current.forEach((animation) => animation.cancel());
    releaseDrag(false);
    gesture.current = undefined;
    pointers.current.clear();
    surface.current?.style.removeProperty('--look-offset');
    tap.current = undefined;
  }
  useLayoutEffect(() => {
    reset();
  }, [path, motion]);
  useLayoutEffect(() => {
    if (!path) return;
    const resize = () => {
      slide.current?.cancel();
      reset();
    };
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [path]);
  // Browsing the main pane whilst pinned must retain the reference's pan and zoom.
  useLayoutEffect(() => {
    reset();
    zoom(1);
  }, [reference, reference ? null : path]);

  function measure() {
    const [a, b] = [...pointers.current.values()];
    return { center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: distance(a, b) || 1 };
  }
  /** Keep the outgoing frame beside its replacement until the strip settles. */
  function settleSlide(offset: number, edge = false) {
    if (!motion || !offset) return;
    const track = surface.current?.querySelector<HTMLElement>('[data-quick-pane=active] .paper-reel');
    if (!track?.animate) return;
    slide.current?.cancel();
    track.dataset.settling = 'true';
    const animation = track.animate(
      [{ transform: `translateX(${offset}px)` }, { transform: 'none' }],
      edge
        ? { duration: 375, easing: 'cubic-bezier(.16,.77,.23,1.2)' }
        : { duration: 235, easing: 'cubic-bezier(.19,.77,.2,1)' }
    );
    slide.current = animation;
    function finish() {
      if (slide.current !== animation) return;
      delete track!.dataset.settling;
      slide.current = undefined;
    }
    void animation.finished.then(finish, finish);
  }
  useLayoutEffect(() => () => slide.current?.cancel(), [motion]);
  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    const pane = (e.target as Element).closest<HTMLElement>('[data-quick-pane]');
    if (!pane || e.button !== 0 || pointers.current.size >= 2) return;
    slide.current?.cancel();
    zoomTracks.current.forEach((animation) => animation.cancel());
    const p = point(e);
    pointers.current.set(e.pointerId, p);
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!gesture.current) {
      gesture.current = {
        start: p,
        base: value.current,
        box: pane.getBoundingClientRect(),
        canSwipe: pane.dataset.quickPane === 'active',
        startedAt: performance.now(),
      };
    } else {
      releaseDrag();
      gesture.current.pinch = measure();
      gesture.current.base = value.current;
      surface.current?.style.removeProperty('--look-offset');
    }
  }
  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!g || !pointers.current.has(e.pointerId)) return;
    const p = point(e);
    pointers.current.set(e.pointerId, p);
    const { box, base, pinch } = g;
    if (pinch && pointers.current.size === 2) {
      const now = measure();
      const ratio = clamp((base.scale * now.distance) / pinch.distance, 1, 4) / base.scale;
      const x = (pinch.center.x - box.left) / box.width - 0.5;
      const y = (pinch.center.y - box.top) / box.height - 0.5;
      zoom(
        base.scale * ratio,
        x + (base.x - x) * ratio + (now.center.x - pinch.center.x) / box.width,
        y + (base.y - y) * ratio + (now.center.y - pinch.center.y) / box.height
      );
      return;
    }
    if (pinch) return;
    const dx = p.x - g.start.x,
      dy = p.y - g.start.y;
    if (base.scale > 1) return zoom(base.scale, base.x + dx / box.width, base.y + dy / box.height);
    if (!g.axis && Math.max(Math.abs(dx), Math.abs(dy)) > 7) g.axis = Math.abs(dx) > Math.abs(dy) * 1.14 ? 'x' : 'y';
    if (!motion || !g.canSwipe) return;
    if (g.axis === 'x') {
      const canStep = dx > 0 ? previous : next;
      const offset = canStep ? dx * 0.93 : Math.sign(dx) * 54 * (1 - Math.exp(-Math.abs(dx) / 127));
      e.currentTarget.dataset.swiping = 'true';
      e.currentTarget.style.setProperty('--look-offset', `${offset}px`);
    } else if (g.axis === 'y') {
      const panel = e.currentTarget.closest<HTMLElement>('.paper-look');
      if (!panel) return;
      const progress = clamp(dy / (innerHeight * 0.58), 0, 1),
        scale = 1 - 0.24 * progress;
      const firstMove = !panel.style.transform;
      if (firstMove) panel.getAnimations?.().forEach((a) => a.cancel());
      panel.style.transform = `translate3d(${dx * 0.28}px,${Math.max(-12, dy < 0 ? dy * 0.09 : dy * 0.83)}px,0) scale(${scale})`;
      panel.style.opacity = String(1 - 0.16 * progress);
      panel.style.borderRadius = `${Math.min(28, progress * 76)}px`;
      const layer = document.querySelector<HTMLElement>('.nfc-quicklook-overlay');
      if (layer) {
        if (firstMove) layer.getAnimations?.().forEach((a) => a.cancel());
        layer.style.opacity = String(1 - progress);
      }
    }
  }
  function onPointerUp(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current;
    if (!pointers.current.delete(e.pointerId) || pointers.current.size || !g) return;
    gesture.current = undefined;
    const p = point(e),
      dx = p.x - g.start.x,
      dy = p.y - g.start.y;
    const actual = e.type === 'pointerup',
      elapsed = Math.max(18, performance.now() - g.startedAt);
    if (
      actual &&
      !g.pinch &&
      g.canSwipe &&
      g.base.scale === 1 &&
      g.axis !== 'x' &&
      dy > Math.abs(dx) * 1.3 &&
      (dy > Math.max(94, innerHeight * 0.14) || (dy > 46 && dy / elapsed > 0.66))
    )
      return onDismiss();
    releaseDrag();
    const offset = parseFloat(surface.current?.style.getPropertyValue('--look-offset') || '0');
    surface.current?.style.removeProperty('--look-offset');
    if (g.pinch || !actual) return;
    if (g.base.scale === 1 && g.canSwipe && g.axis !== 'y' && Math.abs(dx) > Math.max(42, Math.abs(dy) * 1.3)) {
      const direction = dx > 0 ? -1 : 1;
      const canStep = direction < 0 ? previous : next;
      if (canStep) onStep(direction);
      settleSlide(offset + (canStep ? direction * g.box.width : 0), !canStep);
    } else if (distance(p, g.start) < 8 && elapsed < 280) {
      if (tap.current && performance.now() - tap.current.time < 320 && distance(tap.current.at, p) < 27) {
        zoomAt(p, g.box);
        tap.current = undefined;
      } else tap.current = { at: p, time: performance.now() };
    } else settleSlide(offset);
  }
  function onWheel(e: WheelEvent<HTMLDivElement>) {
    if (!e.ctrlKey && !e.metaKey) zoom(value.current.scale - e.deltaY * 0.004);
  }
  return {
    surface,
    reset,
    zoom,
    percent,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel: onPointerUp,
      onLostPointerCapture: onPointerUp,
      onWheel,
    },
  };
}
