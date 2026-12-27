import React, { useRef } from 'react';
import { useLocation } from 'react-router-dom';
import * as Dialog from '@radix-ui/react-dialog';
import { GlobalSearch } from './GlobalSearch';
import type { SearchStart } from './searchReturn';
import { Sidebar } from '../Sidebar';
import { ConsoleIcon } from '../ui/ConsoleIcon';

interface Props {
  open: boolean;
  searching?: boolean;
  initial?: SearchStart;
  onSearch?: () => void;
  onClose: () => void;
  opener: React.RefObject<HTMLElement>;
}

/** One keyboard-accessible tool directory, centered on desktop and docked on mobile. */
export const ResponsiveNav: React.FC<Props> = ({ open, onClose, opener, searching, onSearch, initial }) => {
  const content = useRef<HTMLDivElement>(null);
  const compareBack = useRef<() => void>();
  const location = useLocation();
  const openedAt = useRef('');
  return <Dialog.Root open={open} onOpenChange={next => { if (!next) (compareBack.current ?? onClose)(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className={searching ? 'finder-shade' : 'nfc-v2-mobile-nav-backdrop nfc-studio-nav-backdrop'} />
      <Dialog.Content ref={content} className={searching ? 'finder-panel' : 'nfc-v2-mobile-nav-dialog nfc-studio-tools-dialog'}
        aria-describedby={undefined}
        onOpenAutoFocus={event => {
          openedAt.current = location.pathname + location.search;
          if (searching && initial && window.matchMedia?.('(max-width:700px)').matches) {
            event.preventDefault();
            content.current?.focus({ preventScroll: true });
            return;
          }
          const field = content.current?.querySelector('input');
          if (field && (searching || window.matchMedia?.('(min-width: 768px)').matches)) {
            event.preventDefault();
            field.focus({ preventScroll: true });
          }
        }}
        onCloseAutoFocus={event => {
          if (openedAt.current !== location.pathname + location.search) {
            event.preventDefault();
            document.getElementById('main-content')?.focus({ preventScroll: true });
            return;
          }
          if (opener.current?.isConnected && opener.current.getClientRects().length) {
            event.preventDefault();
            opener.current.focus({ preventScroll: true });
          } else {
            event.preventDefault();
            document.querySelector<HTMLButtonElement>('.nfc-header-nav-toggle')?.focus({ preventScroll: true });
          }
        }}>
        {searching ? <GlobalSearch close={onClose} compareBack={compareBack} initial={initial} /> : <>
          <header className="nfc-studio-tools-title">
            <Dialog.Title>所有工具</Dialog.Title>
            <Dialog.Close className="nfc-v2-mobile-nav-close" aria-label="关闭导航菜单">
              <ConsoleIcon name="x" size={19} />
            </Dialog.Close>
          </header>
          <Sidebar onNavigate={onClose} onSearch={onSearch} />
        </>}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
};
