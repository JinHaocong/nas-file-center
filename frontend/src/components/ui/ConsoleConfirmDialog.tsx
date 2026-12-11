import React from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ConsoleButton, type ConsoleButtonProps } from './ConsoleButton';
import { ConsoleIcon } from './ConsoleIcon';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: React.ReactNode;
  confirmText: string;
  onConfirm: () => void;
  busy?: boolean;
  disabled?: boolean;
  danger?: boolean;
  className?: string;
  icon?: React.ReactNode;
  confirmIcon?: React.ReactNode;
  confirmButtonRef?: React.Ref<HTMLButtonElement>;
  confirmVariant?: ConsoleButtonProps['variant'];
  cancelText?: string;
  secondaryAction?: React.ReactNode;
  actionFeedback?: React.ReactNode;
  role?: 'alertdialog';
  launcher?: React.RefObject<HTMLElement>;
  returnFocusFallback?: () => HTMLElement | null;
}

/** Explicit destructive confirmation. Never dismiss an in-flight request. */
export const ConsoleConfirmDialog: React.FC<Props> = ({
  open, onOpenChange, title, description, confirmText, onConfirm,
  busy = false, disabled = false, danger = true, className = '', icon, confirmIcon, role, launcher, returnFocusFallback,
  confirmButtonRef, confirmVariant, cancelText = '取消', secondaryAction, actionFeedback,
}) => {
  // Controlled dialogs have no Dialog.Trigger: remember the actual keyboard
  // opener before Radix moves focus into the confirmation portal.
  const returnFocusTarget = React.useRef<HTMLElement | null>(null);
  const cancelButton = React.useRef<HTMLButtonElement>(null);
  const leavingCopy = React.useRef<{ title: string; description: React.ReactNode; confirmText: string; danger: boolean;
    cancelText: string; confirmVariant?: ConsoleButtonProps['variant'];
    confirmIcon: React.ReactNode; secondaryAction: React.ReactNode; actionFeedback: React.ReactNode }>();
  // A caller may clear its pending action as soon as the dialog starts closing.
  React.useLayoutEffect(() => {
    if (open) leavingCopy.current = { title, description, confirmText, danger, cancelText, confirmVariant,
      confirmIcon, secondaryAction, actionFeedback };
  }, [open, title, description, confirmText, danger, cancelText, confirmVariant, confirmIcon, secondaryAction, actionFeedback]);
  const copy = (open ? undefined : leavingCopy.current) ?? {
    title, description, confirmText, danger, cancelText, confirmVariant, confirmIcon, secondaryAction, actionFeedback,
  };

  return (
    <Dialog.Root open={open} onOpenChange={next => {
      if (!busy) onOpenChange(next);
    }}>
      <Dialog.Portal>
        <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-v2-confirm-overlay" />
        <Dialog.Content
          className={`nfc-v2-dialog nfc-v2-confirm-dialog nfc-overlay-modal ${className}`.trimEnd()}
          role={role ?? 'dialog'}
          aria-modal={role === 'alertdialog' || undefined}
          aria-busy={busy || undefined}
          onOpenAutoFocus={event => {
            const active = launcher?.current ?? document.activeElement;
            returnFocusTarget.current = active instanceof HTMLElement && active !== document.body
              ? active : null;
            // Open at the safe action so pressing Enter can't confirm by surprise.
            if (cancelButton.current && !cancelButton.current.disabled) {
              event.preventDefault();
              cancelButton.current.focus({ preventScroll: true });
            }
          }}
          onCloseAutoFocus={event => {
            leavingCopy.current = undefined;
            const target = returnFocusTarget.current;
            returnFocusTarget.current = null;
            // Destructive actions may remove or disable their original launcher.
            if (target?.isConnected && !target.matches(':disabled') &&
                !target.closest('[aria-disabled="true"], [inert], [hidden]')) {
              event.preventDefault();
              target.focus({ preventScroll: true });
              return;
            }
            const fallback = returnFocusFallback?.();
            if (!fallback?.isConnected) return;
            event.preventDefault();
            fallback.focus({ preventScroll: true });
          }}
          onKeyDownCapture={event => {
            if (!open) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}
          onPointerDownOutside={event => event.preventDefault()}
        >
          <header className="nfc-v2-dialog-heading">
            <span className={'nfc-v2-dialog-icon' + (copy.danger ? ' is-danger' : '')}>
              {icon ?? <ConsoleIcon name="shield-check" size={20} />}
            </span>
            <div>
              <Dialog.Title>{copy.title}</Dialog.Title>
            </div>
            <button type="button" className="nfc-v2-dialog-close"
              aria-label="关闭确认窗口" disabled={busy}
              onClick={() => { if (!busy) onOpenChange(false); }}>
              <ConsoleIcon name="x" size={18} />
            </button>
          </header>
          <Dialog.Description asChild>
            <div className="nfc-v2-confirm-description">{copy.description}</div>
          </Dialog.Description>
          <div className="nfc-v2-confirm-actions">
            {copy.actionFeedback}
            {copy.secondaryAction ?? <ConsoleButton ref={cancelButton} disabled={busy}
              onClick={() => { if (!busy) onOpenChange(false); }}>{copy.cancelText}</ConsoleButton>}
            <ConsoleButton ref={confirmButtonRef} variant={copy.confirmVariant ?? (copy.danger ? 'danger' : 'primary')}
              disabled={busy || disabled} loading={busy}
              leadingIcon={copy.confirmIcon}
              onClick={() => { if (!busy && !disabled) onConfirm(); }}>
              {copy.confirmText}
            </ConsoleButton>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
