import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Hand, Images, Link2, Maximize2, Minus } from 'lucide-react';

import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConflictHoldButton } from './ConflictHoldButton';

import { requestResponse } from '../../api/request';
import { getStructuredApiError } from '../../api/errors';
import { loadConflictImage, type ConflictImageSide, type MediaConflictEntry, type OrganizerJobId } from '../../api/mediaOrganizerBatch';

import { useResponsive } from '../../hooks/useResponsive';
import { formatBytes } from '../../utils/format';

type Size = { width: number; height: number };
type View = { scale: number; x: number; y: number };
type LoadedImage = { url: string; dimensions: string; format: string; natural: Size };
type ImageLoad = LoadedImage | { error: string };
type Photo = { side: ConflictImageSide; entry: MediaConflictEntry };

const sides = ['source', 'target'] as const;
const labels = { source: '拟移动的图片', target: '目标已有的图片' };
const opposite: Record<ConflictImageSide, ConflictImageSide> = { source: 'target', target: 'source' };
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

/** A pending preview has no execution ID. Use the same authenticated cover as the browser. */
async function previewCover(path: string, signal: AbortSignal) {
  const params = new URLSearchParams({ path, kind: 'file' });
  const response = await requestResponse('/api/media/thumbnail?' + params, { credentials: 'same-origin', signal });
  if (!response.ok || response.headers.get('content-type')?.split(';', 1)[0] !== 'image/jpeg') {
    throw new Error('封面暂不可用');
  }
  return { blob: await response.blob(), dimensions: '', format: '' };
}

/** Load the comparison only while its dialog is mounted and release decoded data on close. */
function useConflictImage(job: OrganizerJobId, unit: string, side: ConflictImageSide, cover?: string) {
  const [image, setImage] = useState<ImageLoad>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    let url = '';
    setImage(undefined);
    const image = cover ? previewCover(cover, controller.signal) : loadConflictImage(job, unit, side, controller.signal);
    void image.then(async ({ blob, ...details }) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      const decoder = new Image();
      decoder.src = url;
      await decoder.decode();
      if (!controller.signal.aborted) {
        setImage({ url, ...details, natural: { width: decoder.naturalWidth, height: decoder.naturalHeight } });
      }
    }).catch(error => {
      if (!controller.signal.aborted) setImage({ error: getStructuredApiError(error).message });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [attempt, job, side, unit, cover]);
  return {
    image,
    retry: () => setAttempt(previous => previous + 1),
    fail: () => setImage({ error: '无法显示这张图片' }),
  };
}

interface PhotoPanelProps {
  photo: Photo;
  peer: Photo;
  images: Record<ConflictImageSide, ReturnType<typeof useConflictImage>>;
  unit: string;
  view: View;
  held: boolean;
  onHold: (side: ConflictImageSide, held: boolean) => void;
  onZoom: (side: ConflictImageSide, scale: number) => void;
  mobile: boolean;
  hidden: boolean;
  active: boolean;
  onPan: (side: ConflictImageSide, offset: Pick<View, 'x' | 'y'>) => void;
  onSelect: (side: ConflictImageSide) => void;
}

/** Move the photo within its fitted frame. On mobile an outward edge swipe changes sides. */
function ComparisonPhoto({ photo, peer, images, unit, view, held, mobile, hidden, active, onPan, onSelect, onHold, onZoom }: PhotoPanelProps) {
  const side = photo.side;
  const ready = sides.every(key => {
    const state = images[key].image;
    return state && 'url' in state;
  });
  const showing = held && ready ? peer : photo;
  const { entry } = showing;
  const { image, retry } = images[showing.side];
  const rect = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Size>({ width: 0, height: 0 });
  const drag = useRef<{ id: number; x: number; y: number; from: View; swipe: boolean } | null>(null);
  const loaded = image && 'url' in image ? image : undefined;
  const geometry = loaded ? photoGeometry(loaded.natural, viewport, view) : undefined;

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
    if (held || !loaded || !geometry || !event.isPrimary || event.button !== 0) return;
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
  return <section className="nfc-conflict-compare-photo" data-side={side} data-showing={showing.side} data-active={active || undefined}
    hidden={hidden} aria-label={labels[side]}>
    <header>
      <span className="nfc-conflict-compare-icon"><ConsoleIcon name="image" size={18} /></span>
      <div><h3>{entry.name}</h3><CodePath value={entry.path} displayValue={shortPath} copy={false} /></div>
    </header>
    <div className="nfc-conflict-compare-viewport" ref={rect} data-pannable={canPan || undefined} data-loaded={!!loaded || undefined}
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
      {sides.map(key => {
        const data = images[key].image;
        if (!data || !('url' in data)) return null;
        const shown = key === showing.side;
        const frame = photoGeometry(data.natural, viewport, view);
        return <img key={key} src={data.url} alt={shown ? entry.name : ''} aria-hidden={!shown} draggable={false}
          style={{ width: frame.width, height: frame.height, translate: `${frame.x}px ${frame.y}px`, visibility: shown ? 'visible' : 'hidden' }}
          onError={images[key].fail} />;
      })}
      {loaded ? <>
        <span className="nfc-conflict-side-label" aria-live="polite">{labels[showing.side]}</span>
        <span className="nfc-conflict-scale-label">{Math.round(view.scale * 100)}%</span>
      </> : image && 'error' in image ? <div role="alert" className="nfc-conflict-compare-message">
          <ConsoleIcon name="image-off" size={23} /><span>{image.error}</span><ConsoleButton size="sm" onClick={retry}>重试</ConsoleButton>
        </div> : <div role="status" className="nfc-conflict-compare-message">
          <ConsoleIcon name="image" size={23} />正在读取图片…
        </div>}
    </div>
    <footer>
      <div className="nfc-conflict-peer-zoom" role="group" aria-label={labels[side] + '缩放'}>
        <ConsoleButton size="sm" variant="ghost" aria-label="缩小" disabled={!loaded || view.scale <= 1}
          leadingIcon={<Minus size={15} />} onClick={() => onZoom(side, view.scale - .25)} />
        <ConsoleButton size="sm" variant="ghost" aria-label="适应窗口" disabled={!loaded}
          leadingIcon={<Maximize2 size={14} />} onClick={() => onZoom(side, 1)} />
        <ConsoleButton size="sm" variant="ghost" aria-label="放大" disabled={!loaded || view.scale >= 3}
          leadingIcon={<ConsoleIcon name="plus" size={15} />} onClick={() => onZoom(side, view.scale + .25)} />
      </div>
      <ConflictHoldButton disabled={!ready || hidden} held={held && ready} side={side} onChange={onHold} />
    </footer>
    <details className="nfc-conflict-image-facts">
      <summary>图片信息</summary>
      <dl><div><dt>大小</dt><dd>{entry.bytes === undefined ? '—' : formatBytes(entry.bytes)}</dd></div>
        <div><dt>尺寸</dt><dd>{loaded?.dimensions || '—'}</dd></div>
        <div><dt>格式</dt><dd>{loaded?.format || '—'}</dd></div></dl>
    </details>
  </section>;
}

export interface ConflictComparisonPair {
  source: MediaConflictEntry;
  target: MediaConflictEntry;
}

type PhotoControls = Pick<PhotoPanelProps, 'onHold' | 'onZoom' | 'onPan' | 'onSelect'>;

/** Scope both image requests, their decoded URLs and pointer state to the current pair. */
function ComparisonPhotos({ job, unit, pair, active, linked, views, heldSide, mobile, covers, ...controls }: PhotoControls & {
  job: OrganizerJobId;
  unit: string;
  pair: ConflictComparisonPair;
  covers?: boolean;
  active: ConflictImageSide;
  linked: boolean;
  views: Record<ConflictImageSide, View>;
  heldSide: ConflictImageSide | null;
  mobile: boolean;
}) {
  const images = {
    source: useConflictImage(job, unit, 'source', covers ? pair.source.path : undefined),
    target: useConflictImage(job, unit, 'target', covers ? pair.target.path : undefined),
  };
  return <div className="nfc-conflict-compare-photos">
    {sides.map(side => <ComparisonPhoto key={side} unit={unit} images={images} held={heldSide === side}
      peer={{ side: opposite[side], entry: pair[opposite[side]] }} photo={{ side, entry: pair[side] }}
      view={views[side]} hidden={mobile && active !== side} mobile={mobile} active={!linked && active === side}
      {...controls} />)}
  </div>;
}

interface CompareProps {
  job: OrganizerJobId;
  unit: string;
  pair?: ConflictComparisonPair;
  covers?: boolean;
  initialSide: ConflictImageSide;
  navigation: { position?: number; total?: number; onPrevious?: () => void; onNext?: () => void };
  loading: boolean;
  error?: string;
  onRetry?: () => void;
  returnFocus: () => HTMLElement | null;
  onClose: () => void;
}

/** Keep both rendered frames in one comparison, with one shared view while synchronization is enabled. */
export function OrganizerConflictCompare({ job, unit, pair, covers, initialSide, navigation, loading, error, onRetry,
  returnFocus, onClose }: CompareProps) {
  const { isMobile } = useResponsive();
  const pairKey = pair ? JSON.stringify([job, unit, pair.source.path, pair.target.path]) : null;
  const [previousPairKey, setPreviousPairKey] = useState(pairKey);
  const [active, setActive] = useState(initialSide);
  const [linked, setLinked] = useState(true);
  const [views, setViews] = useState({ source: fitted, target: fitted });
  const [heldSide, setHeldSide] = useState<ConflictImageSide | null>(null);
  if (previousPairKey !== pairKey) {
    // Reset geometry before displaying a different pair while keeping the dialog and link setting mounted.
    setPreviousPairKey(pairKey);
    setActive(initialSide);
    setViews({ source: fitted, target: fitted });
    setHeldSide(null);
  }
  const view = views[active];
  const mobileShown = heldSide === active ? opposite[active] : active;
  /** Release only the pane that owns the hold; preserve the user's active side and both views. */
  const onHold = useCallback((side: ConflictImageSide, down: boolean) => {
    setHeldSide(previous => down ? side : previous === side ? null : previous);
  }, []);
  const unitName = unit.split('/').filter(Boolean).at(-1) ?? unit;

  /** Preserve the active side's state when resynchronizing or switching on mobile. */
  function changeView(side: ConflictImageSide, next: Partial<View>) {
    setViews(current => {
      const value = { ...current[side], ...next };
      return linked ? { source: value, target: value } : { ...current, [side]: value };
    });
  }

  /** Keep the zoom within the displayed controls and recenter at the fit level. */
  function zoom(side: ConflictImageSide, value: number) {
    const scale = clamp(value, 1, 3);
    setActive(side);
    changeView(side, scale === 1 ? fitted : { scale });
  }

  return <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-conflict-compare-overlay" />
      <Dialog.Content className="nfc-conflict-compare" onEscapeKeyDown={event => {
        if (heldSide !== null) { event.preventDefault(); setHeldSide(null); }
      }} onCloseAutoFocus={event => {
        const target = returnFocus();
        if (!target?.isConnected) return;
        event.preventDefault();
        target.focus({ preventScroll: true });
      }} onKeyDown={event => {
        if (!pair || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.key === '+' || event.key === '=' || event.key === '-' || event.key === '0') {
          event.preventDefault();
          if (event.key === '0') changeView(active, fitted);
          else zoom(active, view.scale + (event.key === '-' ? -.25 : .25));
        }
      }}>
        <header className="nfc-conflict-compare-heading">
          <span className="nfc-conflict-compare-icon"><Images size={22} strokeWidth={1.8} aria-hidden="true" /></span>
          <div className="nfc-conflict-compare-title">
            <Dialog.Title>{covers ? '对比冲突封面' : '对比冲突图片'}</Dialog.Title><Dialog.Description>{unitName}</Dialog.Description>
          </div>
          <div className="nfc-conflict-compare-heading-actions">
            <div className="nfc-conflict-compare-navigation" role="group" aria-label="切换冲突">
              <ConsoleButton size="sm" variant="ghost" aria-label="上一处冲突"
                aria-disabled={!navigation.onPrevious} leadingIcon={<ConsoleIcon name="chevron-left" size={16} />}
                onClick={navigation.onPrevious} />
              <span aria-live="polite">{navigation.position ?? '—'} / {navigation.total ?? '—'}</span>
              <ConsoleButton size="sm" variant="ghost" aria-label="下一处冲突"
                aria-disabled={!navigation.onNext} leadingIcon={<ConsoleIcon name="chevron-right" size={16} />}
                onClick={navigation.onNext} />
            </div>
            <ConsoleButton size="sm" className="nfc-conflict-linked" aria-pressed={linked} disabled={!pair}
              leadingIcon={<Link2 size={15} aria-hidden="true" />} onClick={() => {
                if (!linked) setViews(current => ({ source: current[active], target: current[active] }));
                setLinked(!linked);
              }}>同步缩放</ConsoleButton>
            <Dialog.Close asChild><ConsoleButton size="sm" variant="ghost" aria-label="关闭图片对照"
              leadingIcon={<ConsoleIcon name="x" size={18} />} /></Dialog.Close>
          </div>
        </header>
        {pair && isMobile && <div className="nfc-conflict-compare-switch" role="group" aria-label="选择对照图片">
          {sides.map(side => <button key={side} type="button" aria-pressed={mobileShown === side} onClick={() => setActive(side)}>
            {side === 'source' ? '拟移动的图片' : '目标已有的图片'}
          </button>)}
        </div>}
        {pair ? <ComparisonPhotos key={pairKey} job={job} unit={unit} pair={pair} covers={covers} active={active} linked={linked}
          views={views} heldSide={heldSide} mobile={isMobile} onPan={changeView} onSelect={setActive} onHold={onHold} onZoom={zoom} />
          : <div className="nfc-conflict-compare-placeholder" role={error ? 'alert' : 'status'}>
            <ConsoleIcon name={loading ? 'image' : 'image-off'} size={23} />
            <span>{error ?? (loading ? '正在读取冲突文件…' : '此处没有两张可对照的图片')}</span>
            {error && onRetry && <ConsoleButton size="sm" onClick={onRetry}>重试</ConsoleButton>}
          </div>}
        <footer className="nfc-conflict-compare-controls">
          <small>{pair && <><Hand size={15} strokeWidth={1.8} aria-hidden="true" />
            {isMobile ? view.scale > 1 ? '从边缘滑动切换图片' : '左右滑动切换图片' : '拖动查看细节'} · 按住对照，松开返回
          </>}</small>
          <Dialog.Close asChild><ConsoleButton variant="primary" size="sm">完成</ConsoleButton></Dialog.Close>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
