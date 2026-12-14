import { useRef, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { getStructuredApiError } from '../../api/errors';

export function MediaDialog({ open, title, children, onClose, busy = false }: {
  open: boolean;
  title: string;
  children: ReactNode;
  onClose: () => void;
  busy?: boolean;
}) {
  const opener = useRef<HTMLElement | null>(null);
  return <Dialog.Root open={open} onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="md-shade" />
      <Dialog.Content className="md-dialog" aria-describedby={undefined} aria-busy={busy || undefined}
        onOpenAutoFocus={() => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const fallback = document.querySelector<HTMLButtonElement>('.md-review-page [data-action="plan"]');
          (opener.current?.isConnected ? opener.current : fallback)?.focus({ preventScroll: true });
        }}>
        <header>
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Close aria-label="关闭" disabled={busy}><X size={19} /></Dialog.Close>
        </header>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

export function LoadError({ error, retry }: { error: unknown; retry: () => void }) {
  return <div className="md-empty" role="alert">
    <strong>{getStructuredApiError(error).message}</strong>
    <ConsoleButton onClick={retry}>重试</ConsoleButton>
  </div>;
}
