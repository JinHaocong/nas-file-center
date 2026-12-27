import { useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { Eye, FileText, Folder, FolderOpen, Folders, Info, SquareCheckBig, Star, Workflow } from 'lucide-react';

import { ConsoleSheet } from '../../components/ui/ConsoleSheet';
import { WorkspaceCopyPath } from './WorkspaceCopyPath';

import type { DirectoryItem, User } from '../../types';

export interface WorkspaceMenuTarget {
  entry: DirectoryItem;
  trigger: HTMLButtonElement;
  x: number;
  y: number;
}

interface Props {
  target: WorkspaceMenuTarget;
  mobile: boolean;
  account: User['id'] | null;
  favorite?: boolean;
  busy: boolean;
  canPreview: boolean;
  organizer: string;
  returnState: { fileWorkspaceReturn: string };
  savePosition: () => void;
  onClose: () => void;
  onOpen: () => void;
  onInspect: () => void;
  onPreview: () => void;
  onChoose: () => void;
  onFavorite: () => void;
  onWorkflow: () => void;
}

/** Use the selected entry's full path even when another row is being inspected. */
export function WorkspaceEntryMenu({ target, mobile, account, favorite, busy, canPreview, organizer,
  returnState, savePosition, onClose, onOpen, onInspect, onPreview, onChoose, onFavorite, onWorkflow }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = useRef(onClose);
  dismiss.current = onClose;
  const { entry, trigger, x, y } = target;
  const directory = entry.type === 'directory';
  useLayoutEffect(() => {
    const menu = panel.current;
    if (mobile || !menu) return;
    const place = () => {
      const box = menu.getBoundingClientRect();
      menu.style.left = `${Math.max(10, Math.min(x, window.innerWidth - box.width - 10))}px`;
      menu.style.top = `${Math.max(10, Math.min(y, window.innerHeight - box.height - 10))}px`;
    };
    const outside = (event: Event) => {
      if (event.target instanceof Node && !menu.contains(event.target)) dismiss.current();
    };
    const resize = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(place) : undefined;
    resize?.observe(menu);
    place();
    menu.querySelector('button')?.focus({ preventScroll: true });
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', place);
    return () => {
      resize?.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', place);
    };
  }, [mobile, x, y]);

  useLayoutEffect(() => {
    if (!mobile || !trigger?.isConnected) return;
    trigger.dataset.lifted = 'true';
    return () => { delete trigger.dataset.lifted; };
  }, [mobile, trigger]);

  function act(run: () => void) {
    return () => {
      onClose();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
      run();
    };
  }
  function browse(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || mobile) return;
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      onClose();
      trigger.focus({ preventScroll: true });
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const options = [...event.currentTarget.querySelectorAll<HTMLElement>('a,button:not(:disabled)')];
      const i = options.indexOf(document.activeElement as HTMLElement);
      options[(i + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length]?.focus();
    }
  }
  const menu = <div className="paper-file-menu" ref={panel} role="group" aria-label={entry.name} onKeyDown={browse}>
    <strong>{directory ? <Folder size={17} /> : <FileText size={17} />}<span>{entry.name}</span></strong>
    {directory && <button type="button" onClick={act(onOpen)}><FolderOpen size={17} />打开目录<kbd>↵</kbd></button>}
    {canPreview && <button type="button" onClick={act(onPreview)}><Eye size={17} />快速查看<kbd>Space</kbd></button>}
    <button type="button" onClick={act(onInspect)}><Info size={17} />{directory ? '目录详情' : '文件详情'}</button>
    {entry.type === 'file' && <button type="button" onClick={act(onChoose)}><SquareCheckBig size={17} />加入选择</button>}
    <WorkspaceCopyPath path={entry.path} account={account} />
    {directory && <>
      {favorite !== undefined && <button type="button" onClick={act(onFavorite)} disabled={busy} aria-pressed={favorite}>
        <Star size={17} />{favorite ? '取消收藏' : '收藏目录'}</button>}
      <Link to={organizer} state={returnState} onClick={savePosition}><Folders size={17} />预览整理</Link>
      <button type="button" onClick={act(onWorkflow)}><Workflow size={17} />运行工作流</button>
    </>}
  </div>;
  if (mobile) return <ConsoleSheet open title={directory ? '目录操作' : '文件操作'} className="paper-file-actions-sheet"
    onClose={onClose} returnFocusFallback={() => trigger}>{menu}</ConsoleSheet>;
  return createPortal(menu, document.body);
}
