import { useLayoutEffect, useRef } from 'react';

import type { DirectoryItem } from '../../types';

function visibleRect(node: Element | null | undefined) {
  const box = node?.getBoundingClientRect();
  if (box?.width && box.height && box.top < window.innerHeight && box.bottom > 0) return box;
}

/** Reuse a decoded, local object URL. A selection animation never starts another NAS read. */
function flyThumbnail(
  source: HTMLImageElement,
  origin: DOMRect,
  destination: DOMRect,
  adding: boolean,
  viewer: boolean,
  delay: number,
  running: Map<HTMLImageElement, Animation>
) {
  if (running.size >= 5) {
    const oldest = running.keys().next().value;
    if (oldest) {
      running.get(oldest)?.cancel();
      oldest.remove();
      running.delete(oldest);
    }
  }
  const flight = source.cloneNode(false) as HTMLImageElement;
  flight.className = 'paper-flight';
  flight.setAttribute('aria-hidden', 'true');
  flight.dataset.direction = adding ? 'in' : 'out';
  const width = Math.min(origin.width, viewer ? 108 : 88);
  const height = Math.min(origin.height, width * 0.83);
  const dx = destination.left + destination.width / 2 - origin.left - origin.width / 2;
  const dy = destination.top + destination.height / 2 - origin.top - origin.height / 2;
  const lift = Math.min(76, Math.hypot(dx, dy) * 0.18);
  const end = destination.height > 95 ? 1.25 : 0.42;
  Object.assign(flight.style, {
    width: `${width}px`,
    height: `${height}px`,
    left: `${origin.left + (origin.width - width) / 2}px`,
    top: `${origin.top + (origin.height - height) / 2}px`,
  });
  document.body.append(flight);
  const frames = Array.from({ length: 29 }, (_, i) => {
    const t = adding ? i / 28 : 1 - i / 28;
    const arc = Math.sin(t * Math.PI);
    const scale = 1 + (end - 1) * t + 0.29 * arc;
    const rotate = (dx > 0 ? 1 : -1) * arc * 9;
    return {
      transform: `translate3d(${dx * t}px,${dy * t - lift * arc}px,0) scale(${scale}) rotate(${rotate}deg)`,
      opacity: Math.min(1, (1 - t) * 5, t * 8 + 0.42),
    };
  });
  const animation = flight.animate(frames, {
    duration: adding ? 450 : 355,
    delay,
    fill: 'both',
    easing: 'cubic-bezier(.25,.09,.2,1)',
  });
  running.set(flight, animation);
  const release = () => {
    flight.remove();
    running.delete(flight);
  };
  void animation.finished.then(release, release);
}

/** Limit each sweep to three visible thumbnails. Never retain an image across permission or scope changes. */
export function usePickFlight(files: ReadonlyMap<string, DirectoryItem> | null, active: boolean, scope: string) {
  const previous = useRef<{ files: typeof files; stack?: DOMRect }>();
  const running = useRef(new Map<HTMLImageElement, Animation>());
  useLayoutEffect(
    () => () => {
      for (const [image, motion] of running.current) {
        motion.cancel();
        image.remove();
      }
      running.current.clear();
      previous.current = undefined;
    },
    [active, scope]
  );
  useLayoutEffect(() => {
    if (!active || !document.body?.animate || !document.querySelector) return;
    const before = previous.current;
    const viewer = document.querySelector('.paper-look');
    const summary = document.querySelector('.paper-pick-dock .nfc-selection-review-trigger');
    const pile =
      viewer?.querySelector('.nfc-quicklook-pick-bar [role=status]') ??
      document.querySelector('.paper-picked-stack') ??
      document.querySelector('.paper-mini-stack') ??
      summary;
    const stack = visibleRect(pile) ?? visibleRect(summary);
    previous.current = { files, stack };
    if (!before || before.files === files || before.files?.size === files?.size) return;
    const adding = (files?.size ?? 0) > (before.files?.size ?? 0);
    const changed = adding ? files : before.files;
    const other = adding ? before.files : files;
    const destination = stack ?? before.stack;
    if (!destination || !changed) return;
    const nodes = document.querySelectorAll<HTMLElement>(
      viewer
        ? '.paper-look [data-frame=current]'
        : '.nfc-file-workspace-list-scroll [data-pick-entry], .nfc-file-workspace-list-scroll [data-workspace-entry]'
    );
    const rows = new Map(Array.from(nodes, (row) => [row.dataset.pickEntry ?? row.dataset.workspaceEntry, row]));
    let count = 0;
    for (const file of [...changed.values()].reverse()) {
      if (count === 3) break;
      if (other?.has(file.path)) continue;
      const source = rows.get(file.path)?.querySelector<HTMLImageElement>(viewer ? 'img' : '.paper-file-thumb img');
      if (!source?.complete || !source.naturalWidth || !source.currentSrc.startsWith('blob:')) continue;
      const origin = visibleRect(source);
      if (!origin) continue;
      flyThumbnail(source, origin, destination, adding, !!viewer, count * 49, running.current);
      count++;
    }
    if (count && adding)
      pile?.animate?.([{ scale: '1' }, { scale: '1.055' }, { scale: '1' }], {
        delay: 285,
        duration: 245,
        easing: 'ease-out',
      });
  }, [active, files, scope]);
}
