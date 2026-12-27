import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Eye, GripVertical, PencilLine, SquareCheckBig, X } from 'lucide-react';
import { Link, type LinkProps } from 'react-router-dom';

import { useWorkspaceMotionEnabled } from '../../hooks/useWorkspaceMotion';

import type { DirectoryItem } from '../../types';

interface Props {
  mobile: boolean;
  disabled: boolean;
  files: DirectoryItem[];
  copied?: boolean;
  onCopy: () => void;
  renameState: LinkProps['state'];
  onNavigate: () => void;
  currentFiles: DirectoryItem[];
  onCheck: (files: DirectoryItem[], on: boolean) => void;
  onPreview?: () => void;
  onExit: () => void;
  outlet?: HTMLDivElement | null;
  children: ReactNode;
}
type Seat = { edge: 'top' | 'bottom'; align: 0 | 1 | 2 };
const memory = new Map<string, Seat>();
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const key = (mobile: boolean) => `nfc_pick_dock_${mobile ? 'phone' : 'desk'}`;
function initial(mobile: boolean): Seat {
  try {
    const data = JSON.parse(sessionStorage.getItem(key(mobile)) ?? 'null');
    if (data && ['top', 'bottom'].includes(data.edge) && [0, 1, 2].includes(data.align)) return data;
  } catch {
    /* Storage can be disabled. The current tab still remembers the seat. */
  }
  return memory.get(key(mobile)) ?? { edge: 'bottom', align: 1 };
}
function remember(mobile: boolean, seat: Seat) {
  memory.set(key(mobile), seat);
  try {
    sessionStorage.setItem(key(mobile), JSON.stringify(seat));
  } catch {
    /* Keep this tab's memory. */
  }
}

/** The rail owns one line of space; the floating surface can move without covering file controls. */
export function WorkspaceSelectionDock({
  mobile,
  disabled,
  files,
  copied,
  onCopy,
  renameState,
  onNavigate,
  currentFiles,
  onCheck,
  onPreview,
  onExit,
  outlet,
  children,
}: Props) {
  const [seat, setSeat] = useState(() => initial(mobile));
  const anchor = useRef<HTMLDivElement>(null),
    bar = useRef<HTMLElement>(null),
    ghost = useRef<HTMLDivElement>(null);
  const snapFrom = useRef<DOMRect>();
  const snap = useRef<Animation>();
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    dx: number;
    dy: number;
    moved: boolean;
    dest: Seat;
    last: number;
    tilt: number;
  }>();
  const enabled = useWorkspaceMotionEnabled();
  const available = currentFiles.filter((f) => f.type === 'file');
  const chosen = new Set(files.map((f) => f.path));
  const all = !!available.length && available.every((f) => chosen.has(f.path));
  const previewDisabled = !files.length || disabled;
  // A phone may cross the tablet breakpoint on rotation. Keep the edge the user parked it on.
  useLayoutEffect(() => {
    remember(mobile, seat);
  }, [mobile, seat]);
  function area() {
    const slot = anchor.current!,
      host = slot.closest('.nfc-file-workspace-center')!,
      toolbar = host.querySelector('.nfc-file-workspace-toolbar');
    const r = host.getBoundingClientRect(),
      source = slot.getBoundingClientRect();
    const viewport = window.visualViewport;
    const inset = mobile ? 6 : 14,
      ww = Math.min(innerWidth, viewport?.width || innerWidth),
      hh = Math.min(innerHeight, viewport ? viewport.height + viewport.offsetTop : innerHeight);
    const dock = document.querySelector('.nfc-v2-mobile-dock')?.getBoundingClientRect();
    const portrait = ww < 768 && (ww < 560 || hh > 540 || ww < hh);
    const floor = Math.min(hh, dock?.height && dock.width > ww * 0.65 ? dock.top : portrait ? hh - 71 : hh);
    const height = bar.current?.offsetHeight || 58;
    const gap = hh <= 540 && ww >= 560 && ww > hh ? 6 : 10;
    const top = clamp((toolbar?.getBoundingClientRect().bottom ?? r.top) + Math.min(gap, 8),
      (viewport?.offsetTop ?? 0) + 8, floor - height - gap);
    const bottom = Math.max(top, Math.min(floor - 1, r.bottom) - height - gap);
    const width = Math.max(1, Math.min(mobile ? 424 : 536, source.width - inset * 2, ww - 16));
    const left = clamp(source.left + inset, 8, ww - width - 8);
    const right = clamp(source.right - inset - width, left, ww - width - 8);
    return { left, right, top, bottom, width, height, slot: source };
  }
  function move(node: HTMLElement, x: number, y: number, width: number) {
    node.style.width = width + 'px';
    node.style.transform = `translate3d(${Math.round(x)}px,${Math.round(y)}px,0) rotate(var(--pick-angle,0deg))`;
  }
  function place() {
    if (!bar.current || !anchor.current || drag.current) return;
    const a = area();
    const x = a.left + ((a.right - a.left) * seat.align) / 2;
    const y = clamp(a.slot.top + (a.slot.height - a.height) / 2, a.top, a.bottom);
    const before = bar.current.style.transform;
    move(bar.current, x, y, a.width);
    if (before !== bar.current.style.transform) snap.current?.cancel();
    bar.current.dataset.ready = 'true';
  }
  useLayoutEffect(() => {
    const slot = anchor.current,
      node = bar.current;
    if (!slot || !node) return;
    // Reflow and viewport updates always land immediately. Only an intentional release can spring.
    place();
    const from = snapFrom.current;
    snapFrom.current = undefined;
    if (from && enabled && node.animate) {
      snap.current = node.animate(
        [{ transform: `translate3d(${from.left}px,${from.top}px,0)` }, { transform: node.style.transform }],
        { duration: 320, easing: 'cubic-bezier(.17,.78,.24,1.08)' }
      );
    }
    function resize() {
      snap.current?.cancel();
      snapFrom.current = undefined;
      drag.current = undefined;
      if (ghost.current) ghost.current.hidden = true;
      if (bar.current) {
        delete bar.current.dataset.dragging;
        bar.current.style.removeProperty('--pick-angle');
      }
      place();
    }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => place());
    observer?.observe(slot);
    observer?.observe(node);
    observer?.observe(slot.closest('.nfc-file-workspace-center')!);
    // Header collapse can shift the entire list without changing its size.
    const heading = slot.closest('.nfc-file-workspace')?.querySelector('.paper-file-heading');
    if (heading) observer?.observe(heading);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('scroll', place);
    document.addEventListener('scroll', place, true);
    return () => {
      snap.current?.cancel();
      observer?.disconnect();
      window.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('resize', resize);
      window.visualViewport?.removeEventListener('scroll', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [seat, mobile, !!outlet, enabled]);
  function down(e: PointerEvent<HTMLButtonElement>) {
    if (e.button !== 0 || !e.isPrimary || !bar.current) return;
    const r = bar.current.getBoundingClientRect();
    snap.current?.cancel();
    drag.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      dx: e.clientX - r.x,
      dy: e.clientY - r.y,
      last: e.clientY,
      tilt: 0,
      moved: false,
      dest: seat,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function follow(e: PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id || !bar.current || !ghost.current) return;
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 4) return;
    d.moved = true;
    bar.current.dataset.dragging = 'true';
    const a = area(),
      x = clamp(e.clientX - d.dx, a.left, a.right),
      y = clamp(e.clientY - d.dy, a.top, a.bottom);
    const align =
      mobile || a.right - a.left < 20 ? 1 : (Math.round((2 * (x - a.left)) / (a.right - a.left)) as 0 | 1 | 2);
    // Require a deliberate crossing so a small finger tremor won't flip the target.
    const middle = (a.top + a.bottom) / 2;
    const margin = Math.min(18, (a.bottom - a.top) * 0.12);
    const edge = Math.abs(y - middle) < margin ? d.dest.edge : y < middle ? 'top' : 'bottom';
    if (enabled && edge !== d.dest.edge) ghost.current.animate?.([{ opacity: 0.25 }, { opacity: 1 }], { duration: 170 });
    d.dest = { edge, align };
    if (enabled) {
      d.tilt = 0.62 * d.tilt + 0.38 * clamp((d.last - e.clientY) * 0.14, -2.1, 2.1);
      d.last = e.clientY;
      bar.current.style.setProperty('--pick-angle', `${d.tilt}deg`);
    }
    move(bar.current, x, y, a.width);
    ghost.current.hidden = false;
    ghost.current.style.height = `${a.height}px`;
    move(ghost.current, a.left + ((a.right - a.left) * align) / 2, a[edge], a.width);
  }
  function dock(next: Seat) {
    snapFrom.current = bar.current?.getBoundingClientRect();
    setSeat(next);
  }
  function finish(e: PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = undefined;
    delete bar.current!.dataset.dragging;
    bar.current!.style.removeProperty('--pick-angle');
    ghost.current!.hidden = true;
    if (d.moved && e.type === 'pointerup') dock(d.dest);
    else place();
  }
  const compactRename = !outlet;
  const renameContent = (
    <>
      <PencilLine size={16} />
      {!compactRename && '批量重命名'}
    </>
  );
  const rename = !files.length ? null : disabled ? (
    <button type="button" disabled className="paper-rename" aria-label="批量重命名">
      {renameContent}
    </button>
  ) : (
    <Link
      className="paper-rename nfc-file-check-rename"
      to="/rename?mode=selected"
      state={renameState}
      aria-label="批量重命名"
      title="批量重命名"
      onClick={onNavigate}
    >
      {renameContent}
    </Link>
  );
  const tools = (
    <div className="nfc-file-check-buttons">
      <button type="button" disabled={previewDisabled} onClick={onCopy}>
        {copied ? <Check size={16} /> : <Copy size={16} />}
        {copied ? '已复制' : `复制 ${files.length} 条路径`}
      </button>
      {rename}
    </div>
  );
  const label = seat.edge === 'bottom' ? '移至上方' : '移至下方';
  const controls = (
    <>
      <div ref={ghost} className="paper-dock-target" aria-hidden="true" hidden />
      <footer
        ref={bar}
        className="nfc-file-check-actions paper-pick-dock"
        data-edge={seat.edge}
        data-motion={enabled || undefined}
        aria-label="所选文件操作"
      >
        <button
          type="button"
          className="paper-bar-grab"
          aria-label={`拖动操作栏，${label}`}
          title={`拖动停靠，双击${label}`}
          onPointerDown={down}
          onPointerMove={follow}
          onPointerUp={finish}
          onPointerCancel={finish}
          onLostPointerCapture={finish}
          onDoubleClick={() => dock({ ...seat, edge: seat.edge === 'top' ? 'bottom' : 'top' })}
          onKeyDown={(e) => {
            if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Enter', ' '].includes(e.key)) {
              e.preventDefault();
              e.stopPropagation();
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
                dock({ ...seat, align: e.key === 'ArrowLeft' ? 0 : 2 });
              else
                dock({
                  ...seat,
                  edge:
                    e.key === 'ArrowUp'
                      ? 'top'
                      : e.key === 'ArrowDown'
                        ? 'bottom'
                        : seat.edge === 'top'
                          ? 'bottom'
                          : 'top',
                });
            }
          }}
        >
          <GripVertical size={18} />
        </button>
        {children}
        <i className="paper-separator" />
        <button
          type="button"
          className="paper-all"
          onClick={() => onCheck(available, !all)}
          disabled={disabled || !available.length}
          aria-pressed={all}
          title="选择本页所有文件"
          aria-label={all ? '取消本页选择' : '选择本页所有文件'}
        >
          <SquareCheckBig size={16} />
          <span>{all ? '取消全选' : '全选'}</span>
        </button>
        {onPreview && (
          <button
            type="button"
            className="paper-preview"
            onClick={onPreview}
            disabled={disabled}
            aria-label={files.length ? '快速查看所选文件' : '快速查看本页文件'}
            title="快速查看"
          >
            <Eye size={18} />
            <span>快速查看</span>
          </button>
        )}
        <button
          type="button"
          className="paper-copy"
          onClick={onCopy}
          disabled={previewDisabled}
          data-copied={copied || undefined}
          title="复制路径"
          aria-label="复制所选路径"
        >
          {copied ? <Check size={17} /> : <Copy size={16} />}
          <span>{copied ? '已复制' : '复制路径'}</span>
        </button>
        {compactRename && rename}
        <button className="paper-close" type="button" title="结束多选" aria-label="结束多选" onClick={onExit}>
          <X size={17} />
        </button>
        {copied && (
          <output role="status" className="paper-copy-note">
            <Check size={15} />
            已复制 {files.length} 条路径
          </output>
        )}
        {copied === false && (
          <output role="alert" className="paper-copy-note">
            复制失败，请重试
          </output>
        )}
      </footer>
    </>
  );
  return (
    <>
      <div ref={anchor} className="paper-bar-slot" data-seat={seat.edge} aria-hidden="true" />
      {outlet && createPortal(tools, outlet)}
      {typeof document !== 'undefined' && document.body ? createPortal(controls, document.body) : controls}
    </>
  );
}
