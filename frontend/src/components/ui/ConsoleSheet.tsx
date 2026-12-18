import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';

import { ConsoleIcon } from './ConsoleIcon';

import { useMobileSheetDetents } from './useMobileSheetDetents';

interface Props {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: React.ReactNode;
  className?: string;
  leadingIcon?: React.ReactNode;
  titleAside?: React.ReactNode;
  footer?: React.ReactNode;
  dismissDisabled?: boolean;
  returnFocusFallback?: () => HTMLElement | null;
  mobileDetents?: boolean;
  mobileBackdrop?: React.ReactNode;
  covered?: boolean;
  focusSheetOnOpen?: boolean;
}

/** Right-aligned Radix sheet with controlled close and accessible focus behavior. */
export const ConsoleSheet: React.FC<Props> = ({
  open, onClose, title, description, children, className = '',
  leadingIcon, titleAside, footer, dismissDisabled = false, returnFocusFallback, mobileDetents = false, mobileBackdrop,
  covered = false, focusSheetOnOpen = false,
}) => {
  // Controlled Sheets have no Dialog.Trigger, so remember the active launcher
  // before the portal moves keyboard focus into the inspector.
  const returnFocusTarget = React.useRef<HTMLElement | null>(null);
  const { sheet, full, handle } = useMobileSheetDetents(open && mobileDetents);
  const bodyId = React.useId();
  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next && !dismissDisabled) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-v2-sheet-overlay">
          {mobileDetents && mobileBackdrop && <div className="nfc-v2-sheet-mobile-backdrop" aria-hidden="true">
            {mobileBackdrop}
          </div>}
        </Dialog.Overlay>
        <Dialog.Content
          ref={mobileDetents ? sheet : undefined}
          className={'nfc-v2-sheet nfc-overlay-drawer ' + className}
          data-sheet-detent={mobileDetents ? (full ? 'full' : 'half') : undefined}
          {...(covered ? { inert: '' } : {})}
          aria-hidden={covered || undefined}
          {...(description ? {} : { 'aria-describedby': undefined })}
          aria-busy={dismissDisabled || undefined}
          onEscapeKeyDown={event => {
            // Let an open secondary-actions panel consume Escape before its sheet.
            if (dismissDisabled || document.activeElement?.closest('.nfc-overflow-actions[data-open], .nfc-workspace-path-copy[data-open]')) event.preventDefault();
            // A dialog opened from inside the sheet (history cleanup, confirms) is
            // portaled above it. Its Escape closes only that dialog, not the sheet.
            const owner = event.target instanceof Element ? event.target.closest('[role="dialog"], [role="alertdialog"]') : null;
            if (owner && !owner.classList.contains('nfc-v2-sheet')) event.preventDefault();
          }}
          onPointerDownOutside={event => { if (dismissDisabled) event.preventDefault(); }}
          onOpenAutoFocus={event => {
            const active = document.activeElement;
            returnFocusTarget.current = active instanceof HTMLElement && active !== document.body
              ? active : null;
            if (focusSheetOnOpen && event.currentTarget instanceof HTMLElement) {
              event.preventDefault();
              event.currentTarget.focus({ preventScroll: true });
            }
          }}
          onCloseAutoFocus={event => {
            const target = returnFocusTarget.current;
            returnFocusTarget.current = null;
            // Lists can refresh or remove the opener; never focus detached or
            // disabled elements. Fall back to Radix's normal close semantics.
            if (target?.isConnected && !target.matches(':disabled') &&
                !target.closest('[aria-disabled="true"], [inert], [hidden]') && target.getClientRects().length) {
              event.preventDefault();
              target.focus({ preventScroll: true });
              return;
            }
            const fallback = returnFocusFallback?.();
            if (!fallback?.isConnected) return;
            event.preventDefault();
            fallback.focus({ preventScroll: true });
          }}
        >
          <header className="nfc-v2-sheet-header">
            {mobileDetents ? <button type="button" className="nfc-v2-sheet-grabber"
              aria-label={full ? '收至半屏' : '展开至全屏'} aria-expanded={full} aria-controls={bodyId}
              {...handle} /> : <span className="nfc-v2-sheet-handle" aria-hidden="true" />}
            {leadingIcon}
            <div className="nfc-v2-sheet-heading">
              <div className="nfc-v2-sheet-title-row">
                <Dialog.Title>{title}</Dialog.Title>
                {titleAside}
              </div>
              {description && <Dialog.Description className="nfc-v2-sheet-description">
                {description}
              </Dialog.Description>}
            </div>
            <Dialog.Close asChild>
              <button type="button" className="nfc-v2-dialog-close"
                aria-label="关闭详情抽屉" disabled={dismissDisabled}>
                <ConsoleIcon name="x" size={20} />
              </button>
            </Dialog.Close>
          </header>
          <div className="nfc-v2-sheet-body" id={mobileDetents ? bodyId : undefined}>{children}</div>
          {footer && <footer className="nfc-v2-sheet-footer">{footer}</footer>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
