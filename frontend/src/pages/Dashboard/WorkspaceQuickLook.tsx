import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowLeftRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Film,
  Image,
  Pin,
  PinOff,
  SquareCheckBig,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import { useWorkspaceMotionEnabled } from '../../hooks/useWorkspaceMotion';
import { usePaper } from '../../contexts/PaperContext';
import { formatBytes } from '../../utils/format';
import { animateQuickLookPanel } from './quickLookMotion';
import { useQuickLookSwipe } from './useQuickLookSwipe';

import type { DirectoryItem } from '../../types';

interface WorkspaceQuickLookProps {
  entries: DirectoryItem[];
  pickedOnly?: boolean;
  pickedCount?: number;
  onScope?: (pickedOnly: boolean) => void;
  path: string | null;
  pickedFiles: ReadonlyMap<string, DirectoryItem> | null;
  onTogglePick: (entry: DirectoryItem) => void;
  onSelect: (entry: DirectoryItem) => void;
  onClose: () => void;
  restoreFocus: () => void;
}

const stripLimit = 7;

interface FrameProps {
  file: DirectoryItem;
  label?: string;
  reference?: boolean;
  onDecoded?: (path: string, url: string) => void;
  peekURL?: string;
  previous?: DirectoryItem;
  next?: DirectoryItem;
}

function Frame({ file, reference = false, label, onDecoded, peekURL, previous, next }: FrameProps) {
  return (
    <div
      className="paper-look-pane"
      data-quick-pane={reference ? 'reference' : 'active'}
      onLoadCapture={(event) => {
        if (onDecoded && event.target instanceof HTMLImageElement) onDecoded(file.path, event.target.currentSrc);
      }}
    >
      <div className="paper-reel">
        {[file, previous, next].map(
          (candidate) =>
            candidate && (
              <div
                className="paper-slide"
                key={candidate.path}
                data-pick-entry={candidate.path}
                data-frame={candidate === file ? 'current' : candidate === previous ? 'previous' : 'next'}
                aria-hidden={candidate !== file || undefined}
              >
                <MediaThumbnail
                  path={candidate.path}
                  kind={mediaThumbnailKind(candidate.path) ?? 'file'}
                  size="cover"
                />
              </div>
            )
        )}
      </div>
      <p className="nfc-quicklook-unavailable" role="status">
        此文件没有可用缩略图
      </p>
      {peekURL && <img src={peekURL} className="paper-look-peek" alt="" draggable={false} />}
      {label && (
        <div className="paper-look-caption">
          {reference && <Pin size={14} />}
          {label}
          <span>{peekURL ? '松开返回主图' : file.name}</span>
        </div>
      )}
      {!peekURL && mediaThumbnailKind(file.path) === 'video' && (
        <span className="nfc-quicklook-video-mark">
          <Film size={14} aria-hidden="true" />
          视频封面
        </span>
      )}
    </div>
  );
}

/** A pinned reference can only come from the same live, permission-checked result page. */
export function WorkspaceQuickLook({
  entries,
  path,
  pickedOnly = false,
  pickedCount = 0,
  onScope,
  pickedFiles,
  onTogglePick,
  onSelect,
  onClose,
  restoreFocus,
}: WorkspaceQuickLookProps) {
  const panel = useRef<HTMLDivElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const panelMotion = useRef<Animation | null>(null);
  const closing = useRef(false);
  const [pinned, setPinned] = useState<string>();
  const [holding, setHolding] = useState(false);
  // Reuse the reference's live blob while held. Swapping the primary thumbnail would refetch both images.
  const [decoded, setDecoded] = useState<{ path: string; src: string }>();
  const { motion: preference } = usePaper();
  const motion = useWorkspaceMotionEnabled() && preference !== 'off';
  const index = entries.findIndex((entry) => entry.path === path);
  const entry = entries[index];
  const reference = entry && entries.find((row) => row.path === pinned && row.path !== path);
  const peekURL = reference && decoded?.path === reference.path ? decoded.src : undefined;
  const previous = entries[index - (entries[index - 1]?.path === pinned ? 2 : 1)];
  const next = entries[index + (entries[index + 1]?.path === pinned ? 2 : 1)];
  const kind = entry && mediaThumbnailKind(entry.path);
  const picked = entry && pickedFiles?.has(entry.path);
  const stripStart = Math.max(0, Math.min(index - Math.floor(stripLimit / 2), entries.length - stripLimit));
  const strip = entries.slice(stripStart, stripStart + stripLimit);
  const { surface, reset, zoom, percent, handlers } = useQuickLookSwipe({
    path,
    reference: reference?.path,
    motion,
    previous: Boolean(previous),
    next: Boolean(next),
    onStep: (direction) => select(direction === -1 ? previous : next),
    onDismiss: dismiss,
  });

  useEffect(() => () => panelMotion.current?.cancel(), []);
  useEffect(() => {
    if (motion || !panelMotion.current) return;
    panelMotion.current.cancel();
    panelMotion.current = null;
    if (closing.current) onClose();
  }, [motion, onClose]);
  useEffect(() => {
    if (!entry || pinned === path || (pinned && !entries.some((file) => file.path === pinned))) {
      setPinned(undefined);
      setDecoded(undefined);
      setHolding(false);
    }
  }, [entry, entries, pinned, path]);
  useEffect(() => {
    if (!holding) return;
    const stop = () => setHolding(false);
    const release = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() === 'c') stop();
    };
    window.addEventListener('blur', stop);
    window.addEventListener('keyup', release);
    return () => {
      window.removeEventListener('blur', stop);
      window.removeEventListener('keyup', release);
    };
  }, [holding]);

  function select(candidate?: DirectoryItem) {
    if (!candidate || closing.current || candidate.path === pinned) return;
    reset();
    setHolding(false);
    onSelect(candidate);
  }
  function toggleReference() {
    setHolding(false);
    setDecoded(undefined);
    if (pinned) return setPinned(undefined);
    const sibling = next ?? previous;
    if (!entry || !sibling || closing.current) return;
    setPinned(entry.path);
    select(sibling);
  }
  function browse(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.nativeEvent.isComposing ||
      closing.current
    )
      return;
    const command = event.key.toLowerCase();
    if (!['arrowleft', 'arrowright', 'm', 'p', 'c', ' ', '=', '-', '0'].includes(command)) return;
    if (command === ' ' && (event.target as Element).closest('button')) return;
    event.preventDefault();
    if (command === 'arrowleft' || command === 'arrowright') return select(command === 'arrowleft' ? previous : next);
    if (event.repeat) return;
    if (command === 'm' && entry && !holding) onTogglePick(entry);
    if (command === 'p') toggleReference();
    if (command === 'c' && peekURL) setHolding(true);
    if (command === ' ') dismiss();
    if (command === '0') zoom(1);
    if (command === '=' || command === '-') zoom(percent / 100 + (command === '=' ? 0.5 : -0.5));
  }
  function dismiss() {
    if (closing.current) return;
    const animation =
      motion && panel.current && entry && animateQuickLookPanel(panel.current, entry.path, false, panelMotion.current);
    reset();
    if (!animation) return onClose();
    closing.current = true;
    panelMotion.current = animation;
    void animation.finished.then(
      () => {
        if (panel.current && panelMotion.current === animation) onClose();
      },
      () => {}
    );
  }
  function openViewer(event: Event) {
    event.preventDefault();
    closing.current = false;
    closer.current?.focus({ preventScroll: true });
    if (!motion || !panel.current || !entry) return;
    const animation = animateQuickLookPanel(panel.current, entry.path, true, panelMotion.current);
    panelMotion.current = animation ?? null;
    if (animation)
      void animation.finished.then(
        () => {
          if (panelMotion.current !== animation || closing.current) return;
          panelMotion.current = null;
          animation.cancel();
        },
        () => {}
      );
  }

  const descriptor =
    entry &&
    [kind === 'video' ? '视频封面' : '图片', entry.size == null ? '' : formatBytes(entry.size)]
      .filter(Boolean)
      .join(' · ');
  return (
    <Dialog.Root
      open={Boolean(entry)}
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-quicklook-overlay" />
        <Dialog.Content
          ref={panel}
          className="nfc-quicklook-dialog paper-look"
          onKeyDown={browse}
          onOpenAutoFocus={openViewer}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            reset();
            closing.current = false;
            panelMotion.current?.cancel();
            panelMotion.current = null;
            restoreFocus();
          }}
        >
          <header className="nfc-quicklook-heading">
            <span className="nfc-quicklook-kind" aria-hidden="true">
              {kind === 'video' ? <Film size={18} /> : <Image size={18} />}
            </span>
            <div className="nfc-quicklook-heading-copy">
              <Dialog.Title title={entry?.name}>{entry?.name ?? '快速查看'}</Dialog.Title>
              <Dialog.Description>{descriptor}</Dialog.Description>
            </div>
            {entry && (
              <span className="nfc-quicklook-index" aria-live="polite">
                {index + 1} / {entries.length}
              </span>
            )}
            {onScope && (
              <div
                role="group"
                aria-label="快览范围"
                className="paper-look-scope"
                data-picked={pickedOnly || undefined}
              >
                <button type="button" data-look-scope="all" aria-pressed={!pickedOnly} onClick={() => onScope(false)}>
                  本页全部
                </button>
                <button
                  type="button"
                  data-look-scope="picked"
                  aria-pressed={pickedOnly}
                  disabled={!pickedCount}
                  aria-label="仅已选"
                  title={pickedCount ? '只看本页已选图片与视频' : '本页暂无已选图片或视频'}
                  onClick={() => onScope(true)}
                >
                  仅已选{pickedCount > 0 && <small>{pickedCount}</small>}
                </button>
              </div>
            )}
            {entries.length > 1 && (
              <button
                type="button"
                className="paper-look-pin"
                aria-pressed={!!reference}
                aria-keyshortcuts="P"
                onClick={toggleReference}
              >
                {reference ? <PinOff size={16} /> : <Pin size={16} />}
                {reference ? '取消固定' : '固定参考图'}
                <kbd>P</kbd>
              </button>
            )}
            <Dialog.Close asChild>
              <button type="button" ref={closer} className="nfc-quicklook-control" aria-label="关闭快览">
                <X size={18} />
              </button>
            </Dialog.Close>
          </header>
          {entry && (
            <div className="nfc-quicklook-media" ref={surface} {...handlers}>
              {reference && (
                <Frame file={reference} label="参考图" reference onDecoded={(path, src) => setDecoded({ path, src })} />
              )}
              <Frame
                file={entry}
                previous={previous}
                next={next}
                peekURL={holding ? peekURL : undefined}
                label={reference ? (holding ? '正在对照' : '主图') : undefined}
              />
              <button
                type="button"
                className="nfc-quicklook-control is-previous"
                onClick={() => select(previous)}
                aria-label="上一项"
                disabled={!previous}
              >
                <ChevronLeft size={18} />
              </button>
              <button
                type="button"
                className="nfc-quicklook-control is-next"
                onClick={() => select(next)}
                aria-label="下一项"
                disabled={!next}
              >
                <ChevronRight size={18} />
              </button>
            </div>
          )}
          {entry && (
            <div className="nfc-quicklook-pick-bar">
              <div className="paper-look-zoom">
                <button
                  type="button"
                  aria-label="缩小"
                  disabled={percent <= 100}
                  onClick={() => zoom(percent / 100 - 0.5)}
                >
                  <ZoomOut size={17} />
                </button>
                <button type="button" aria-label="恢复原始缩放" onClick={() => zoom(1)}>
                  {percent}%
                </button>
                <button
                  type="button"
                  aria-label="放大"
                  disabled={percent >= 400}
                  onClick={() => zoom(percent / 100 + 0.5)}
                >
                  <ZoomIn size={17} />
                </button>
              </div>
              {reference && (
                <button
                  type="button"
                  className="paper-look-hold"
                  disabled={!peekURL}
                  aria-pressed={holding}
                  aria-keyshortcuts="C"
                  onPointerDown={(e) => {
                    if (e.button === 0) {
                      e.currentTarget.setPointerCapture(e.pointerId);
                      setHolding(true);
                    }
                  }}
                  onLostPointerCapture={() => setHolding(false)}
                  onPointerUp={() => setHolding(false)}
                  onPointerCancel={() => setHolding(false)}
                  onKeyDown={(e) => {
                    if ([' ', 'Enter'].includes(e.key)) {
                      e.preventDefault();
                      setHolding(true);
                    }
                  }}
                  onKeyUp={() => setHolding(false)}
                  onBlur={() => setHolding(false)}
                >
                  <ArrowLeftRight size={16} />
                  按住对照<kbd>C</kbd>
                </button>
              )}
              <span role="status">已选 {(pickedFiles?.size ?? 0).toLocaleString()} 项</span>
              <button
                type="button"
                className="nfc-quicklook-pick-toggle"
                aria-pressed={Boolean(picked)}
                aria-keyshortcuts="M"
                disabled={holding}
                aria-label="选中此文件"
                onClick={() => {
                  if (!closing.current) onTogglePick(entry);
                }}
              >
                {picked ? <Check size={16} /> : <SquareCheckBig size={16} />}
                <strong>{picked ? '已选中' : '选中此项'}</strong>
                <kbd>M</kbd>
              </button>
            </div>
          )}
          {entry && (
            <div className="nfc-quicklook-strip" role="group" aria-label="当前页缩略图">
              {strip.map((candidate) => (
                <button
                  type="button"
                  key={candidate.path}
                  title={candidate.name}
                  aria-label={`${candidate.name}${pickedFiles?.has(candidate.path) ? '，已选中' : ''}`}
                  data-reference={candidate.path === pinned || undefined}
                  disabled={candidate.path === pinned}
                  aria-current={entry.path === candidate.path ? 'true' : undefined}
                  onClick={() => select(candidate)}
                >
                  <MediaThumbnail
                    path={candidate.path}
                    kind={mediaThumbnailKind(candidate.path) ?? 'file'}
                    size="small"
                  />
                  {candidate.path === pinned && (
                    <i className="paper-look-marker">
                      <Pin size={11} />
                    </i>
                  )}
                  {pickedFiles?.has(candidate.path) && (
                    <i className="nfc-quicklook-pick-mark" aria-hidden="true">
                      <Check size={11} />
                    </i>
                  )}
                </button>
              ))}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
