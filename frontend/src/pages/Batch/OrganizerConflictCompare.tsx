import { useEffect, useRef, useState, type PointerEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Hand, Images, Link2, Maximize2, Minus } from 'lucide-react';

import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { StatusBadge } from '../../components/ui/StatusBadge';

import { getStructuredApiError } from '../../api/errors';
import { loadConflictImage, type ConflictImageSide, type MediaConflictEntry, type OrganizerJobId } from '../../api/mediaOrganizerBatch';

import { useResponsive } from '../../hooks/useResponsive';
import { formatBytes } from '../../utils/format';

type Size = { width: number; height: number };
type View = { scale: number; x: number; y: number };
type ImageLoad = { url: string; dimensions: string; format: string } | { error: string };
type Photo = { side: ConflictImageSide; entry: MediaConflictEntry };

const sides = ['source', 'target'] as const;
const labels = { source: '拟移动的文件', target: '目标已有的文件' };
const fitted: View = { scale: 1, x: 0, y: 0 };
const keyboardOffsets: Partial<Record<string, [number, number]>> = {
  ArrowLeft: [.14, 0], ArrowRight: [-.14, 0], ArrowUp: [0, .14], ArrowDown: [0, -.14],
};
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Fit by real dimensions, then retain a relative offset so mismatched aspect ratios stay in sync. */
function photoGeometry(image: Size, viewport: Size, view: View) {
  const ratio = view.scale * Math.min(viewport.width / image.width, viewport.height / image.height);
  const width = image.width * ratio;
  const height = image.height * ratio;
  const xLimit = Math.max(0, (width - viewport.width) / 2);
  const yLimit = Math.max(0, (height - viewport.height) / 2);
  return { width, height, xLimit, yLimit, x: view.x * xLimit, y: view.y * yLimit };
}

/** Load the comparison only while its dialog is mounted and release decoded data on close. */
function useConflictImage(job: OrganizerJobId, unit: string, side: ConflictImageSide) {
  const [image, setImage] = useState<ImageLoad>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let url = '';
    setImage(undefined);
    void loadConflictImage(job, unit, side, controller.signal).then(({ blob, ...details }) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setImage({ url, ...details });
    }).catch(error => {
      if (!controller.signal.aborted) setImage({ error: getStructuredApiError(error).message });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [attempt, job, side, unit]);
  return {
    image,
    retry: () => setAttempt(previous => previous + 1),
    fail: () => setImage({ error: '无法显示这张图片' }),
  };
}

interface PhotoPanelProps {
  photo: Photo;
  job: OrganizerJobId;
  unit: string;
  view: View;
  mobile: boolean;
  hidden: boolean;
  active: boolean;
  onPan: (side: ConflictImageSide, offset: Pick<View, 'x' | 'y'>) => void;
  onSelect: (side: ConflictImageSide) => void;
}

/** Move the photo within its fitted frame. On mobile an outward edge swipe changes sides. */
function ComparisonPhoto({ photo, job, unit, view, mobile, hidden, active, onPan, onSelect }: PhotoPanelProps) {
  const { side, entry } = photo;
  const { image, retry, fail } = useConflictImage(job, unit, side);
  const rect = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  const [natural, setNatural] = useState<Size>();
  const drag = useRef<{ id: number; x: number; y: number; from: View; swipe: boolean } | null>(null);
  const loaded = image && 'url' in image ? image : undefined;
  const geometry = natural ? photoGeometry(natural, viewport, view) : undefined;

  useEffect(() => {
    const element = rect.current;
    if (!element) return;
    const measure = () => {
      setViewport(previous => {
        const width = element.clientWidth;
        const height = element.clientHeight;
        return previous.width === width && previous.height === height ? previous : { width, height };
      });
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    if (!observer) window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      if (!observer) window.removeEventListener('resize', measure);
    };
  }, [hidden]);

  /** A swipe at fit or from the edge switches photos without changing their shared position. */
  function start(event: PointerEvent<HTMLDivElement>) {
    if (!loaded || !geometry || !event.isPrimary || event.button !== 0) return;
    onSelect(side);
    const position = event.currentTarget.getBoundingClientRect();
    const touch = mobile && event.pointerType !== 'mouse';
    drag.current = {
      id: event.pointerId, x: event.clientX, y: event.clientY, from: view,
      swipe: touch && (view.scale === 1 || event.clientX - position.left < 30 || position.right - event.clientX < 30),
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  /** Apply an offset against the original pointer position to avoid rounding drift. */
  function move(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!geometry || !current || current.id !== event.pointerId || current.swipe) return;
    const { xLimit, yLimit } = geometry;
    onPan(side, {
      x: xLimit > 0 ? clamp(current.from.x + (event.clientX - current.x) / xLimit, -1, 1) : current.from.x,
      y: yLimit > 0 ? clamp(current.from.y + (event.clientY - current.y) / yLimit, -1, 1) : current.from.y,
    });
  }

  /** Commit only intentional horizontal movement toward the neighboring image. */
  function end(event: PointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (current?.id !== event.pointerId) return;
    drag.current = null;
    const dx = event.clientX - current.x;
    if (!current.swipe || Math.abs(dx) < 42 || Math.abs(dx) <= Math.abs(event.clientY - current.y) * 1.3) return;
    if (side === 'source' && dx < 0) onSelect('target');
    if (side === 'target' && dx > 0) onSelect('source');
  }

  const shortPath = entry.path.startsWith(unit + '/') ? '…/' + entry.path.slice(unit.length + 1) : undefined;
  const canPan = !!geometry && (geometry.xLimit > 0 || geometry.yLimit > 0);
  return <section className="nfc-conflict-compare-photo" data-side={side} data-active={active || undefined}
    hidden={hidden} aria-label={labels[side]}>
    <header>
      <span className="nfc-conflict-compare-icon"><ConsoleIcon name="image" size={18} /></span>
      <div><h3>{entry.name}</h3><CodePath value={entry.path} displayValue={shortPath} copy={false} /></div>
      <StatusBadge status={side === 'source' ? 'ready' : 'partial'} label={labels[side]} />
    </header>
    <div className="nfc-conflict-compare-viewport" ref={rect} data-pannable={canPan || undefined}
      aria-label={`图片预览 ${entry.name}`} tabIndex={loaded ? 0 : undefined}
      onFocus={() => onSelect(side)} onPointerDown={start} onPointerMove={move} onPointerUp={end}
      onPointerCancel={() => { drag.current = null; }} onLostPointerCapture={() => { drag.current = null; }}
      onKeyDown={event => {
        const step = keyboardOffsets[event.key];
        if (!step || !canPan) return;
        event.preventDefault();
        onPan(side, {
          x: geometry.xLimit > 0 ? clamp(view.x + step[0], -1, 1) : view.x,
          y: geometry.yLimit > 0 ? clamp(view.y + step[1], -1, 1) : view.y,
        });
      }}>
      {loaded ? <img src={loaded.url} alt={entry.name} draggable={false}
        style={geometry ? { width: geometry.width, height: geometry.height, translate: `${geometry.x}px ${geometry.y}px` } : { visibility: 'hidden' }}
        onLoad={event => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
        onError={fail} />
        : image && 'error' in image ? <div role="alert" className="nfc-conflict-compare-message">
          <ConsoleIcon name="image-off" size={23} /><span>{image.error}</span><ConsoleButton size="sm" onClick={retry}>重试</ConsoleButton>
        </div> : <div role="status" className="nfc-conflict-compare-message">
          <ConsoleIcon name="image" size={23} />正在读取图片…
        </div>}
    </div>
    <footer>
      <span>{[entry.bytes === undefined ? '' : formatBytes(entry.bytes), loaded?.dimensions].filter(Boolean).join(' · ')}</span>
      <span>{loaded?.format}</span>
    </footer>
  </section>;
}

interface CompareProps {
  job: OrganizerJobId;
  unit: string;
  source: MediaConflictEntry;
  target: MediaConflictEntry;
  initialSide: ConflictImageSide;
  opener: HTMLButtonElement;
  onClose: () => void;
}

/** Keep both rendered frames in one comparison, with one shared view while synchronization is enabled. */
export function OrganizerConflictCompare({ job, unit, source, target, initialSide, opener, onClose }: CompareProps) {
  const { isMobile } = useResponsive();
  const [active, setActive] = useState(initialSide);
  const [linked, setLinked] = useState(true);
  const [views, setViews] = useState({ source: fitted, target: fitted });
  const view = views[active];
  const unitName = unit.split('/').filter(Boolean).at(-1) ?? unit;

  /** Preserve the active side's state when resynchronizing or switching on mobile. */
  function changeView(side: ConflictImageSide, next: Partial<View>) {
    setViews(current => {
      const value = { ...current[side], ...next };
      return linked ? { source: value, target: value } : { ...current, [side]: value };
    });
  }

  /** Keep the zoom within the displayed controls and recenter at the fit level. */
  function zoomBy(scaleDelta: number) {
    const scale = clamp(view.scale + scaleDelta, 1, 3);
    changeView(active, scale === 1 ? fitted : { scale });
  }

  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-conflict-compare-overlay" />
      <Dialog.Content className="nfc-conflict-compare" onCloseAutoFocus={event => {
        if (!opener.isConnected) return;
        event.preventDefault();
        opener.focus({ preventScroll: true });
      }} onKeyDown={event => {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === '+' || event.key === '=' || event.key === '-' || event.key === '0') {
          event.preventDefault();
          if (event.key === '0') changeView(active, fitted);
          else zoomBy(event.key === '-' ? -.25 : .25);
        }
      }}>
        <header className="nfc-conflict-compare-heading">
          <span className="nfc-conflict-compare-icon"><Images size={22} strokeWidth={1.8} aria-hidden="true" /></span>
          <div><Dialog.Title>对比冲突图片</Dialog.Title><Dialog.Description>{unitName}</Dialog.Description></div>
          <Dialog.Close asChild><ConsoleButton size="sm" variant="ghost" aria-label="关闭图片对照"
            leadingIcon={<ConsoleIcon name="x" size={18} />} /></Dialog.Close>
        </header>
        {isMobile && <div className="nfc-conflict-compare-switch" role="group" aria-label="选择对照图片">
          {sides.map(side => <button key={side} type="button" aria-pressed={active === side} onClick={() => setActive(side)}>
            {side === 'source' ? '拟移动的图片' : '目标已有的图片'}
          </button>)}
        </div>}
        <div className="nfc-conflict-compare-photos">
          {sides.map(side => <ComparisonPhoto key={side} job={job} unit={unit}
            photo={{ side, entry: side === 'source' ? source : target }} view={views[side]}
            hidden={isMobile && active !== side} mobile={isMobile} active={!linked && active === side}
            onPan={changeView} onSelect={setActive} />)}
        </div>
        <footer className="nfc-conflict-compare-controls">
          <small><Hand size={15} strokeWidth={1.8} aria-hidden="true" />
            {isMobile ? view.scale > 1 ? '从边缘滑动切换图片' : '左右滑动切换图片' : '拖动查看细节'}
          </small>
          <div className="nfc-conflict-compare-tools">
            <ConsoleButton size="sm" aria-pressed={linked} leadingIcon={<Link2 size={15} aria-hidden="true" />}
              onClick={() => {
                if (!linked) setViews(current => ({ source: current[active], target: current[active] }));
                setLinked(!linked);
              }}>同步缩放</ConsoleButton>
            <div className="nfc-conflict-compare-zoom">
              <ConsoleButton size="sm" variant="ghost" aria-label="缩小" disabled={view.scale <= 1}
                leadingIcon={<Minus size={14} aria-hidden="true" />} onClick={() => zoomBy(-.25)} />
              <output aria-live="polite">{Math.round(view.scale * 100)}%</output>
              <ConsoleButton size="sm" variant="ghost" aria-label="放大" disabled={view.scale >= 3}
                leadingIcon={<ConsoleIcon name="plus" size={15} />} onClick={() => zoomBy(.25)} />
            </div>
            <ConsoleButton size="sm" leadingIcon={<Maximize2 size={14} aria-hidden="true" />}
              onClick={() => changeView(active, fitted)}>适应窗口</ConsoleButton>
          </div>
          <Dialog.Close asChild><ConsoleButton variant="primary" size="sm">完成</ConsoleButton></Dialog.Close>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
