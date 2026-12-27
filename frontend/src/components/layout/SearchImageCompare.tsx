import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { ArrowLeft, ArrowLeftRight, ChevronsLeftRight, Columns2, LockKeyhole, ScanLine, X } from 'lucide-react';

import { MediaThumbnail } from '../ui/MediaThumbnail';
import { useWorkspaceMotionEnabled } from '../../hooks/useWorkspaceMotion';

interface Photo {
  id: string;
  title: string;
  description: string;
  detail?: string;
}
interface Props {
  reference: Photo;
  candidate: Photo;
  onBack: () => void;
  onClose: () => void;
}

/** Pointer interaction snaps at the center. Keys can still reach every individual percentage. */
export function dividerPercent(value: number, snap = false) {
  return snap && Math.abs(value - 50) <= 2.3 ? 50 : Math.max(2, Math.min(98, Math.round(value)));
}

function Divider({ value, change }: { value: number; change: (v: number) => void }) {
  const [dragging, drag] = useState(false);
  function sample(event: PointerEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width > 0) change(dividerPercent(((event.clientX - rect.left) * 100) / rect.width, true));
  }
  return (
    <div
      role="slider"
      className="finder-split"
      aria-label="图片分割位置"
      aria-valuemin={2}
      aria-valuemax={98}
      aria-valuenow={value}
      aria-valuetext={`左侧 ${value}%`}
      tabIndex={0}
      data-center={value === 50}
      data-dragging={dragging}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 10 : 1;
        const target: Record<string, number> = {
          ArrowLeft: value - step,
          ArrowRight: value + step,
          ArrowDown: value - step,
          ArrowUp: value + step,
          Home: 2,
          End: 98,
          Enter: 50,
          ' ': 50,
        };
        if (typeof target[event.key] === 'number') {
          event.preventDefault();
          change(dividerPercent(target[event.key]));
        }
      }}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag(true);
        sample(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) sample(event);
      }}
      onPointerUp={() => drag(false)}
      onPointerCancel={() => drag(false)}
      onLostPointerCapture={() => drag(false)}
      onDoubleClick={() => change(50)}
    >
      <div className="finder-divider">
        <span>
          <ChevronsLeftRight size={23} />
        </span>
      </div>
    </div>
  );
}

/** Keep the same permission-checked thumbnail mounted across swaps and layout changes. */
function CompareFrame({
  item,
  first,
  reference,
  showFilename,
  ready,
}: {
  item: Photo;
  first: boolean;
  reference: boolean;
  showFilename: boolean;
  ready: (value: boolean) => void;
}) {
  const [attempt, retry] = useState(0);
  const [expanded, disclose] = useState(false);
  return (
    <figure data-first={first}>
      <div className="finder-plate" onLoadCapture={() => ready(true)} onErrorCapture={() => ready(false)}>
        <MediaThumbnail key={attempt} path={item.id} kind="image" size="cover" inspectorCover comparison />
        <button
          className="finder-reload"
          type="button"
          aria-label={`重试加载 ${item.id}`}
          onClick={() => retry((n) => n + 1)}
        >
          重新加载
        </button>
        <span className="finder-badge">
          {reference ? 'A' : 'B'}
          <em />
          {reference ? '参考图' : '对照图'}
        </span>
      </div>
      <figcaption className="finder-source">
        <i>{reference ? 'A' : 'B'}</i>
        <button
          type="button"
          title={item.id}
          aria-expanded={expanded}
          aria-label={`${expanded ? '收起' : '查看'}完整路径 ${item.id}`}
          onClick={() => disclose((prev) => !prev)}
        >
          <strong>{item.description.split('/').pop() || '/'}</strong>
          <small>{expanded || showFilename ? item.id : item.description}</small>
        </button>
        <span>{item.detail}</span>
      </figcaption>
    </figure>
  );
}

/** Compare two independent index hits without changing the underlying file selection. */
export function SearchImageCompare({ reference, candidate, onBack, onClose }: Props) {
  const [swapped, swap] = useState(false);
  const [mode, setMode] = useState<'side' | 'slide'>('side');
  const [split, setSplit] = useState(50);
  const [readyA, setReadyA] = useState(false);
  const [readyB, setReadyB] = useState(false);
  const back = useRef<HTMLButtonElement>(null);
  const gallery = useRef<HTMLDivElement>(null);
  const prev = useRef(swapped);
  const motion = useWorkspaceMotionEnabled();
  const canSlide = readyA && readyB;
  const slide = mode === 'slide' && canSlide;
  const sameName = reference.title === candidate.title;
  const pair = swapped ? [candidate, reference] : [reference, candidate];
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    const changed = prev.current !== swapped;
    prev.current = swapped;
    const node = gallery.current;
    if (!changed || !node || slide || !motion || !node.animate) return;
    const panels = Array.from(node.querySelectorAll('figure'));
    const slots = panels.map((el) => [el.offsetLeft, el.offsetTop]);
    const tracks = panels.map((el, i) => {
      const dx = slots[1 - i][0] - slots[i][0],
        dy = slots[1 - i][1] - slots[i][1],
        sign = i ? 1 : -1;
      const midway = `translate(${dx / 2 + (dy ? 32 * sign : 0)}px,${dy / 2 + (dx ? 18 * sign : 0)}px)`;
      return el.animate(
        [
          { transform: `translate(${dx}px,${dy}px)` },
          { transform: `${midway} scale(${i ? 0.975 : 0.87})`, offset: 0.52 },
          { transform: 'none' },
        ],
        { duration: 490, easing: 'cubic-bezier(.28,.02,.18,1)' },
      );
    });
    return () => tracks.forEach((track) => track.cancel());
  }, [swapped, slide, motion]);
  return (
    <section
      className="finder-compare"
      data-mode={slide ? 'slide' : 'side'}
      aria-label="图片对比"
      data-swapped={swapped}
    >
      <header>
        <button type="button" ref={back} className="finder-back" onClick={onBack} aria-label="返回搜索结果">
          <ArrowLeft size={18} />
          <span>搜索结果</span>
        </button>
        <div className="finder-file-heading">
          <strong title={sameName ? reference.title : undefined}>{sameName ? reference.title : '图片对比'}</strong>
          <small>
            <LockKeyhole size={12} />
            只读对比
          </small>
        </div>
        <div className="finder-header-actions">
          <button
            type="button"
            className="finder-swap"
            onClick={() => swap((current) => !current)}
            aria-label="互换图片"
          >
            <ArrowLeftRight size={17} />
            <span>互换</span>
          </button>
          <button type="button" className="finder-leave" onClick={onClose} aria-label="关闭搜索与对比">
            <X size={19} />
          </button>
        </div>
      </header>
      <div ref={gallery} className="finder-gallery" style={{ '--finder-split': split + '%' } as CSSProperties}>
        {pair.map((item, i) => (
          <CompareFrame
            key={item.id}
            item={item}
            first={i === 0}
            reference={item === reference}
            showFilename={!sameName}
            ready={item === reference ? setReadyA : setReadyB}
          />
        ))}
        {slide && <Divider value={split} change={setSplit} />}
      </div>
      <footer>
        <div className="finder-modes" role="group" aria-label="对比方式">
          <button type="button" aria-pressed={!slide} onClick={() => setMode('side')}>
            <Columns2 size={16} />
            并排
          </button>
          <button
            type="button"
            aria-pressed={slide}
            onClick={() => setMode('slide')}
            disabled={!canSlide}
            title={canSlide ? undefined : '两张缩略图载入后可滑动对比'}
          >
            <ScanLine size={16} />
            滑动
          </button>
        </div>
        {slide ? (
          <button type="button" className="finder-center" onClick={() => setSplit(50)} aria-label="恢复居中">
            <b>{split}%</b>
            {split === 50 ? '已居中' : '回到居中'}
          </button>
        ) : (
          <small>
            {reference.description === candidate.description ? '同一目录内的两张图片' : '两张图片来自不同目录'}
          </small>
        )}
      </footer>
    </section>
  );
}
