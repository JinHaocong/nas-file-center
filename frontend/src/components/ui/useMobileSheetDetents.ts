import { useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';

const settleDistance = 36;
const tapMovement = 6;

interface Drag {
  pointer: number;
  origin: number;
  height: number;
  moved: boolean;
}

/** Resize a bottom sheet from its handle while leaving the body scrollable and mounted. */
export function useMobileSheetDetents(open: boolean) {
  const sheet = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const ignoreClick = useRef(false);
  const [full, setFull] = useState(false);

  /** Release the temporary measured height and resume the CSS snap transition. */
  function clearDrag() {
    drag.current = null;
    sheet.current?.style.removeProperty('--nfc-sheet-drag-height');
    sheet.current?.removeAttribute('data-sheet-dragging');
  }

  useLayoutEffect(() => {
    clearDrag();
    ignoreClick.current = false;
    // Let the closing sheet finish at its current height. Reopen at half height.
    if (open) setFull(false);
  }, [open]);

  /** Start from the rendered height, even if the previous snap is still settling. */
  function startDrag(event: PointerEvent<HTMLButtonElement>) {
    const panel = sheet.current;
    if (!panel || !event.isPrimary || event.button !== 0 || drag.current) return;
    ignoreClick.current = false;
    drag.current = { pointer: event.pointerId, origin: event.clientY, height: panel.getBoundingClientRect().height, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  /** Update only the drag height so React does not repaint the sheet body on each touch. */
  function moveDrag(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    const panel = sheet.current;
    if (!current || !panel || current.pointer !== event.pointerId) return;
    const shift = current.origin - event.clientY;
    if (Math.abs(shift) > tapMovement) current.moved = true;
    if (current.moved) {
      panel.setAttribute('data-sheet-dragging', '');
      panel.style.setProperty('--nfc-sheet-drag-height', `${current.height + shift}px`);
    }
  }

  /** Choose a detent by direction and ignore the click synthesized after a drag. */
  function finishDrag(event: PointerEvent<HTMLButtonElement>) {
    const current = drag.current;
    if (!current || current.pointer !== event.pointerId) return;
    const shift = current.origin - event.clientY;
    ignoreClick.current = current.moved || Math.abs(shift) > tapMovement;
    if (Math.abs(shift) >= settleDistance) setFull(shift > 0);
    clearDrag();
  }

  /** A cancelled pointer returns to the current detent without changing it. */
  function cancelDrag(event: PointerEvent<HTMLButtonElement>) {
    if (drag.current?.pointer !== event.pointerId) return;
    ignoreClick.current = drag.current.moved;
    clearDrag();
  }

  /** Native buttons offer the same two heights to keyboard and assistive input. */
  function toggle(event: MouseEvent<HTMLButtonElement>) {
    const wasDrag = event.detail > 0 && ignoreClick.current;
    ignoreClick.current = false;
    if (!wasDrag) setFull(value => !value);
  }

  return {
    sheet,
    full,
    handle: {
      onPointerDown: startDrag,
      onPointerMove: moveDrag,
      onPointerUp: finishDrag,
      onPointerCancel: cancelDrag,
      onLostPointerCapture: cancelDrag,
      onClick: toggle,
    },
  };
}
