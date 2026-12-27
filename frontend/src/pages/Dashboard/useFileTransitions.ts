import { useLayoutEffect, useRef, type RefObject } from 'react';

import type { User } from '../../types';

interface Frames {
  list: RefObject<HTMLDivElement>;
  enabled: boolean;
  owner: User['id'] | null;
  thumbnails: boolean;
  listView: boolean;
  selected: RefObject<HTMLButtonElement>;
  selectedPath: string | null;
  directory?: string;
  ready: boolean;
}
const easing = 'cubic-bezier(.22,.8,.22,1)';

/** Record geometry only on explicit navigation. A background refresh never moves the user's view. */
export function useFileTransitions({
  list,
  enabled,
  owner,
  thumbnails,
  listView,
  selected,
  selectedPath,
  directory,
  ready,
}: Frames) {
  const positions = useRef<Map<HTMLElement, DOMRect>>();
  const origin = useRef<{ path: string; x: number; y: number }>();
  const visited = useRef<string>();
  const departing = useRef<{ tile: HTMLElement; path: string; timer: ReturnType<typeof setTimeout> }>();
  const previous = useRef<{ path: string; top: number }>();

  function clearDeparture() {
    if (!departing.current) return;
    clearTimeout(departing.current.timer);
    departing.current.tile.remove();
    departing.current = undefined;
  }
  useLayoutEffect(
    () => () => {
      clearDeparture();
      visited.current = undefined;
      origin.current = undefined;
      positions.current = undefined;
      previous.current = undefined;
    },
    [enabled, owner, thumbnails]
  );

  function captureLayout() {
    const viewport = list.current;
    if (!enabled || !viewport?.getBoundingClientRect) return;
    const bounds = viewport.getBoundingClientRect();
    const visible = new Map<HTMLElement, DOMRect>();
    for (const tile of viewport.querySelectorAll<HTMLElement>('.paper-file-thumb')) {
      const rect = tile.getBoundingClientRect();
      if (
        rect.width &&
        rect.bottom > Math.max(0, bounds.top) &&
        rect.top < Math.min(window.innerHeight, bounds.bottom)
      ) {
        visible.set(tile, rect);
      }
    }
    positions.current = visible;
  }
  useLayoutEffect(() => {
    const boxes = positions.current;
    positions.current = undefined;
    if (!enabled || !boxes) return;
    const animations: Animation[] = [];
    boxes.forEach((from, tile) => {
      if (!tile.isConnected || !tile.animate) return;
      const to = tile.getBoundingClientRect();
      if (!to.width || to.bottom < 0 || to.top >= window.innerHeight) return;
      const transform = `translate(${from.x - to.x}px,${from.y - to.y}px) scale(${from.width / to.width},${from.height / to.height})`;
      animations.push(tile.animate([{ transform }, { transform: 'none' }], { duration: 360, easing }));
    });
    return () => animations.forEach((animation) => animation.cancel());
  }, [listView, enabled]);

  function captureFolder(path: string) {
    const viewport = list.current;
    origin.current = undefined;
    clearDeparture();
    if (!enabled || !viewport?.getBoundingClientRect) return;
    const source = Array.from(viewport.querySelectorAll<HTMLButtonElement>('[data-workspace-entry]'))
      .find((row) => row.dataset.workspaceEntry === path)
      ?.querySelector('.paper-file-thumb');
    const bounds = viewport.getBoundingClientRect();
    if (source) {
      const start = source.getBoundingClientRect();
      origin.current = { path, x: start.x - bounds.x + start.width / 2, y: start.y - bounds.y + start.height / 2 };
      return;
    }
    if (!thumbnails || !directory?.startsWith(path === '/' ? '/' : path + '/') || !document.body?.animate) return;
    // Use only already decoded thumbnails. A brief return animation should never request media.
    const tile = document.createElement('div');
    tile.className = 'paper-folder-flight';
    tile.setAttribute('aria-hidden', 'true');
    for (const img of viewport.querySelectorAll<HTMLImageElement>('.paper-file-thumb img')) {
      if (!img.complete || !img.naturalWidth || !img.currentSrc.startsWith('blob:')) continue;
      tile.append(img.cloneNode());
      if (tile.childElementCount === 3) break;
    }
    if (!tile.childElementCount) return;
    const width = Math.min(208, bounds.width * 0.56);
    Object.assign(tile.style, {
      width: `${width}px`,
      left: `${bounds.x + (bounds.width - width) / 2}px`,
      top: `${Math.max(bounds.top, 0) + Math.min(innerHeight, bounds.height) * 0.22}px`,
    });
    document.body.append(tile);
    departing.current = { tile, path, timer: setTimeout(clearDeparture, 760) };
  }
  useLayoutEffect(() => {
    if (!ready || !directory) return;
    const source = origin.current,
      viewport = list.current,
      previous = visited.current;
    visited.current = directory;
    origin.current = undefined;
    if (departing.current && departing.current.path !== directory) clearDeparture();
    if (!enabled || !viewport?.animate || !previous || previous === directory) return;
    const child = previous.startsWith(directory === '/' ? '/' : directory + '/');
    const into = directory.startsWith(previous === '/' ? '/' : previous + '/');
    if (!child && !into) return;
    const bounds = viewport.getBoundingClientRect();
    const target =
      child && selected.current?.dataset.kind === 'directory'
        ? selected.current.querySelector<HTMLElement>('.paper-file-thumb')
        : undefined;
    const dest = target?.getBoundingClientRect();
    const x = dest
      ? dest.left - bounds.left + dest.width / 2
      : source?.path === directory
        ? source.x
        : bounds.width * 0.25;
    const y = dest ? dest.top - bounds.top + dest.height / 2 : source?.path === directory ? source.y : 56;
    const pivot = `${Math.max(0, x)}px ${Math.max(0, y)}px`;
    const animation = viewport.animate(
      [
        {
          transformOrigin: pivot,
          transform: child ? 'scale(1.045)' : 'scale(.86)',
          opacity: child ? 0.72 : 0.36,
          clipPath: child
            ? 'inset(0 round 0)'
            : `inset(${Math.max(0, y * 0.44)}px ${Math.max(0, (bounds.width - x) * 0.44)}px ${Math.max(0, (bounds.height - y) * 0.44)}px ${Math.max(0, x * 0.44)}px round 24px)`,
        },
        { transformOrigin: pivot, transform: 'scale(1)', opacity: 1, clipPath: 'inset(0 round 0)' },
      ],
      { duration: child ? 355 : 425, easing }
    );
    const tile = departing.current?.tile;
    if (departing.current) clearTimeout(departing.current.timer);
    departing.current = undefined;
    let flight: Animation | undefined;
    if (tile && dest && tile.isConnected) {
      const from = tile.getBoundingClientRect();
      const dx = dest.x + dest.width / 2 - from.x - from.width / 2;
      const dy = dest.y + dest.height / 2 - from.y - from.height / 2;
      flight = tile.animate(
        [
          { transform: 'scale(1) rotate(1deg)', opacity: 0.94 },
          { transform: `translate(${dx}px,${dy}px) scale(${dest.width / from.width})`, opacity: 0 },
        ],
        { duration: 365, easing: 'cubic-bezier(.3,.15,.2,1)', fill: 'both' }
      );
      void flight.finished.then(
        () => tile.remove(),
        () => tile.remove()
      );
    } else tile?.remove();
    const pulse = target?.animate?.([{ scale: '1' }, { scale: '1.15', offset: 0.38 }, { scale: '1' }], {
      delay: 180,
      duration: 320,
      easing,
    });
    return () => {
      animation.cancel();
      flight?.cancel();
      pulse?.cancel();
      tile?.remove();
    };
  }, [list, directory, ready, enabled, selected, owner, thumbnails]);

  function captureSelection(path: string) {
    const item = selected.current;
    if (enabled && listView && item?.getBoundingClientRect)
      previous.current = { path, top: item.getBoundingClientRect().top };
  }
  useLayoutEffect(() => {
    const item = selected.current,
      from = previous.current;
    previous.current = undefined;
    if (!enabled || !item?.getBoundingClientRect || !from || from.path !== selectedPath) return;
    const delta = from.top - item.getBoundingClientRect().top;
    if (Math.abs(delta) > 310 || !delta) return;
    item.style.setProperty('--file-shift', `${delta}px`);
    return () => {
      item.style.removeProperty('--file-shift');
    };
  }, [enabled, selected, selectedPath]);

  return { captureFolder, captureLayout, captureSelection };
}
