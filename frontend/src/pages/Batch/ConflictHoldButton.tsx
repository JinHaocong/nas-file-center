import { useCallback, useEffect, useRef, type PointerEvent } from 'react';
import { Images } from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import type { ConflictImageSide } from '../../api/mediaOrganizerBatch';

interface Props {
  disabled: boolean;
  held: boolean;
  side: ConflictImageSide;
  onChange: (side: ConflictImageSide, held: boolean) => void;
}

/** Momentary image comparison: pointer, keyboard and interruption paths all release the same hold. */
export function ConflictHoldButton({ disabled, held, side, onChange }: Props) {
  const owner = useRef<number | string | null>(null);
  const release = useCallback(() => {
    if (owner.current === null) return;
    owner.current = null;
    onChange(side, false);
  }, [side, onChange]);

  useEffect(() => {
    function visibilityChanged() {
      if (document.hidden) release();
    }
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', visibilityChanged);
      release();
    };
  }, [release]);
  useEffect(() => {
    if (disabled) release();
  }, [disabled, release]);

  /** Ignore a second contact when a finger already owns pointer capture. */
  function releasePointer(event: PointerEvent<HTMLButtonElement>) {
    if (owner.current === event.pointerId) release();
  }

  const base = side === 'source' ? '来源图' : '目标图';
  const peer = side === 'source' ? '目标图' : '来源图';
  return <ConsoleButton className="nfc-conflict-hold" size="sm" disabled={disabled}
    aria-label={'按住看' + peer} aria-pressed={held} aria-keyshortcuts="Space Enter"
    title={disabled ? '两张图片均载入后可按住对照' : '按住按钮或空格键，松开即返回'}
    leadingIcon={<Images size={15} aria-hidden="true" />}
    onContextMenu={event => event.preventDefault()}
    onPointerDown={event => {
      if (disabled || owner.current !== null || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.currentTarget.focus({ preventScroll: true });
      owner.current = event.pointerId;
      event.currentTarget.setPointerCapture?.(event.pointerId);
      onChange(side, true);
    }}
    onPointerMove={event => {
      if (owner.current !== event.pointerId) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) release();
    }}
    onPointerUp={releasePointer} onPointerLeave={releasePointer} onPointerCancel={releasePointer}
    onLostPointerCapture={releasePointer} onBlur={release}
    onKeyDown={event => {
      if (event.key === 'Escape') { release(); return; }
      if (disabled || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing
        || (event.key !== ' ' && event.key !== 'Enter')) return;
      event.preventDefault();
      if (!event.repeat && owner.current === null) {
        owner.current = event.key;
        onChange(side, true);
      }
    }}
    onKeyUp={event => { if (owner.current === event.key) { event.preventDefault(); release(); } }}>
    {held ? '松开返回' + base : '按住看' + peer}
  </ConsoleButton>;
}
