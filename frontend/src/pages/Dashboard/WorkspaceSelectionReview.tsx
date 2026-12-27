import { useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw } from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsoleSheet } from '../../components/ui/ConsoleSheet';
import { MediaThumbnail } from '../../components/ui/MediaThumbnail';
import type { DirectoryItem } from '../../types';
import { formatBytes } from '../../utils/format';

export interface RemovalReceipt { file: DirectoryItem; index: number; restored: boolean }
interface ReviewProps {
  files: DirectoryItem[];
  size: string;
  mobile: boolean;
  onRemove: (file: DirectoryItem) => void;
  onClear?: () => void;
  receipt?: RemovalReceipt;
  onUndo: (receipt: RemovalReceipt) => void;
  onExpire: (receipt: RemovalReceipt) => void;
  disabled: boolean;
}

/** Mount the desktop panel beside the trigger, outside the scrollable workbench's clipping ancestors. */
function useReviewAnchor(open: boolean, trigger: RefObject<HTMLButtonElement>, panel: RefObject<HTMLElement>) {
  useLayoutEffect(() => {
    const button = trigger.current;
    const popover = panel.current;
    if (!open || !button || !popover) return;
    function place() {
      if (!button || !popover) return;
      const rect = button.getBoundingClientRect();
      const viewport = window.visualViewport;
      const margin = 8;
      const left = (viewport?.offsetLeft ?? 0) + margin;
      const top = (viewport?.offsetTop ?? 0) + margin;
      const width = (viewport?.width ?? window.innerWidth) - 2 * margin;
      const bottom = top + (viewport?.height ?? window.innerHeight) - 2 * margin;
      const above = rect.top - top - margin;
      const below = bottom - rect.bottom - margin;
      const alignAbove = above >= 170 || above > below;
      const maxWidth = Math.min(680, width, (button.closest('footer')?.clientWidth ?? width) - 24);
      popover.style.width = maxWidth + 'px';
      popover.style.left = Math.max(left, Math.min(rect.left, left + width - maxWidth)) + 'px';
      popover.style.maxHeight = Math.max(1, alignAbove ? above : below) + 'px';
      popover.style.top = (alignAbove ? rect.top - margin - popover.offsetHeight : rect.bottom + margin) + 'px';
    }
    place();
    popover.querySelector<HTMLButtonElement>('header button')?.focus({ preventScroll: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(button);
    observer?.observe(popover);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      window.visualViewport?.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('scroll', place);
    };
  }, [open, trigger, panel]);
}

const initialTileCount = 40;

/** Render only a bounded prefix of the selection and keep keyboard focus near a removed tile. */
function ReviewTiles({ files, onRemove, onEmpty, restoredPath }: Pick<ReviewProps, 'files' | 'onRemove'> &
  { onEmpty: () => void; restoredPath?: string }) {
  const [limit, setLimit] = useState(initialTileCount);
  const grid = useRef<HTMLDivElement>(null);
  function remove(file: DirectoryItem, index: number) {
    const buttons = grid.current?.querySelectorAll<HTMLButtonElement>('button[data-remove-picked]');
    const next = buttons?.[index + 1] ?? buttons?.[index - 1];
    if (next) next.focus({ preventScroll: true });
    else onEmpty();
    onRemove(file);
  }
  if (!files.length) return <p className="nfc-selection-review-empty" role="status">已清空选择，可回到列表继续勾选。</p>;
  return <div className="nfc-selection-review-grid" ref={grid}>
    {files.slice(0, limit).map((file, index) => <div className="nfc-selection-review-tile" key={file.path}
      data-restored={restoredPath === file.path || undefined}>
      <div className="nfc-selection-review-photo"><MediaThumbnail path={file.path} kind="file" size="cover" />
        <button type="button" data-remove-picked="" aria-label={'从选择中移除 ' + file.name} title={'从选择中移除 ' + file.name}
          onClick={() => remove(file, index)}><span><ConsoleIcon name="check" size={12} /></span></button>
      </div>
      <strong title={file.name}>{file.name}</strong><small>{file.size == null ? '大小未知' : formatBytes(file.size)}</small>
    </div>)}
    {files.length > limit && <ConsoleButton size="sm" className="nfc-selection-review-more" aria-label="显示更多所选文件"
      onClick={() => setLimit(previous => previous + initialTileCount)}>显示更多（{limit} / {files.length}）</ConsoleButton>}
  </div>;
}

/** Pause the expiry countdown while the user is reading or interacting with the receipt. */
function useRemovalExpiry(receipt: RemovalReceipt | undefined, notice: RefObject<HTMLDivElement>,
  onExpire: ReviewProps['onExpire'], open: boolean) {
  const budget = useRef<{ receipt: RemovalReceipt; remaining: number }>();
  const expire = useRef(onExpire);
  useLayoutEffect(() => { expire.current = onExpire; }, [onExpire]);
  useEffect(() => {
    if (!receipt) { budget.current = undefined; return; }
    if (budget.current?.receipt !== receipt) {
      budget.current = { receipt, remaining: receipt.restored ? 2400 : 12_000 };
    }
    const clock = budget.current;
    const node = open ? notice.current : null;
    let hovered = !!node?.matches(':hover');
    let focused = !!node?.contains(document.activeElement);
    let started = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function pause() {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      clock.remaining = Math.max(0, clock.remaining - (performance.now() - started));
    }
    function sync() {
      if (document.hidden || (!clock.receipt.restored && (hovered || focused))) { pause(); return; }
      if (timer !== undefined) return;
      started = performance.now();
      timer = setTimeout(() => expire.current(clock.receipt), clock.remaining);
    }
    function enter() { hovered = true; sync(); }
    function leave() { hovered = false; sync(); }
    function focusIn() { focused = true; sync(); }
    function focusOut(event: FocusEvent) { focused = !!node?.contains(event.relatedTarget as Node | null); sync(); }
    node?.addEventListener('pointerenter', enter);
    node?.addEventListener('pointerleave', leave);
    node?.addEventListener('focusin', focusIn);
    node?.addEventListener('focusout', focusOut);
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => {
      pause();
      node?.removeEventListener('pointerenter', enter);
      node?.removeEventListener('pointerleave', leave);
      node?.removeEventListener('focusin', focusIn);
      node?.removeEventListener('focusout', focusOut);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [receipt, notice, open]);
}

/** Review the same checked files used by Quick Look, copy paths and the rename handoff. */
export function WorkspaceSelectionReview({ files, mobile, size, onRemove, onClear, receipt, onUndo, onExpire, disabled }: ReviewProps) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const moveFocusAfterUndo = useRef(false);
  const id = useId();
  const wasMobile = useRef(mobile);
  useLayoutEffect(() => {
    if (wasMobile.current !== mobile) {
      wasMobile.current = mobile;
      if (open) { setOpen(false); trigger.current?.focus({ preventScroll: true }); }
    }
  }, [mobile, open]);
  const count = '已选 ' + files.length.toLocaleString() + ' 项';
  const stats = files.length.toLocaleString() + ' 项 · ' + size;
  useReviewAnchor(open && !mobile, trigger, panel);
  useRemovalExpiry(receipt, noticeRef, onExpire, open);
  useLayoutEffect(() => {
    if (!receipt?.restored || !moveFocusAfterUndo.current) return;
    moveFocusAfterUndo.current = false;
    const scope = noticeRef.current?.closest('[role="dialog"],[role="region"]');
    scope?.querySelector<HTMLButtonElement>('[data-restored] [data-remove-picked]')?.focus({ preventScroll: true });
  }, [receipt]);
  useEffect(() => {
    if (!open || mobile) return;
    function outside(event: PointerEvent | FocusEvent) {
      if (event.target instanceof Node && !panel.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setOpen(false);
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open, mobile]);

  function close() {
    setOpen(false);
    if (!mobile) trigger.current?.focus({ preventScroll: true });
  }
  const tiles = <ReviewTiles files={files} onRemove={onRemove} restoredPath={receipt?.restored ? receipt.file.path : undefined} onEmpty={() => {
    (mobile ? done.current : panel.current?.querySelector<HTMLButtonElement>('header button'))?.focus({ preventScroll: true });
  }} />;
  const notice = receipt && <div ref={noticeRef} className="nfc-selection-undo" data-restored={receipt.restored || undefined}>
    <span className="nfc-selection-undo-symbol">{receipt.restored ? <ConsoleIcon name="check" size={14} /> : '−'}</span>
    <span role="status">{receipt.restored ? '已恢复选择' : '已从选择中移出'} <strong title={receipt.file.path}>{receipt.file.name}</strong></span>
    {!receipt.restored && <ConsoleButton size="sm" disabled={disabled} aria-label="撤销取消选择"
      leadingIcon={<RotateCcw size={14} aria-hidden="true" />} onClick={() => {
        moveFocusAfterUndo.current = true;
        onUndo(receipt);
      }}>撤销</ConsoleButton>}
  </div>;
  const clear = files.length > 0 && onClear && <ConsoleButton size="sm" variant="ghost" onClick={() => { close(); onClear(); }}>取消选择</ConsoleButton>;
  const desktopPanel = <section ref={panel} id={id} role="region" aria-label="所选文件" className="nfc-selection-review-panel">
    <header><div><h3>所选文件</h3><small aria-live="polite">{stats}</small></div>
      {clear}
      <ConsoleButton size="sm" variant="ghost" aria-label="收起所选文件" onClick={close} leadingIcon={<ConsoleIcon name="x" size={16} />} />
    </header>
    <div className="nfc-selection-review-scroll">{tiles}</div>
    {notice}
  </section>;
  return <div className="nfc-selection-review" onKeyDown={event => {
    if (open && event.key === 'Escape') {
      event.stopPropagation();
      if (!mobile) { event.preventDefault(); close(); }
    }
  }}>
    <button type="button" ref={trigger} className="nfc-file-check-summary nfc-selection-review-trigger"
      aria-label="核对已选文件" aria-expanded={open} aria-haspopup={mobile ? 'dialog' : undefined}
      aria-controls={open && !mobile ? id : undefined} aria-disabled={!open && !files.length && !receipt}
      onClick={() => {
        if (!open && !files.length && !receipt) return;
        trigger.current?.focus({ preventScroll: true });
        setOpen(current => !current);
      }}>
      {mobile && files.length > 0 && <span className="paper-mini-stack" aria-hidden="true">
        {files.slice(-3).map(file => <MediaThumbnail key={file.path} path={file.path} kind="file" />)}
      </span>}
      {!mobile && <span className="nfc-file-check-symbol"><ConsoleIcon name="list-checks" size={16} /></span>}
      <span><strong>{files.length || receipt ? count : '请选择文件'}</strong>{files.length > 0 && <small>{size}</small>}</span>
      {(open || files.length > 0 || receipt) && <ConsoleIcon name="chevron-down" size={14} className="nfc-selection-review-chevron" />}
    </button>
    {mobile ? <ConsoleSheet open={open} onClose={close} mobileDetents focusSheetOnOpen title="所选文件"
      className="nfc-selection-review-sheet" titleAside={<small aria-live="polite">{stats}</small>}
      returnFocusFallback={() => trigger.current}
      footer={<>{notice}<strong>{count} · {size}</strong>{clear}<ConsoleButton ref={done} variant="primary" onClick={close}>完成</ConsoleButton></>}>
      {tiles}
    </ConsoleSheet> : open && (typeof document !== 'undefined' && document.body ? createPortal(desktopPanel, trigger.current?.closest('.nfc-studio') ?? document.body) : desktopPanel)}
  </div>;
}
