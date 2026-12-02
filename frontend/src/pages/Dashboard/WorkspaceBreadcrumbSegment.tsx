import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';

import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { filesystemApi } from '../../api/filesystem';

interface Props {
  name: string;
  path: string;
  parent: string;
  current: boolean;
  account: string | number | null;
  onNavigate: (path: string) => void;
}

/** A calendar caption is optional. The literal directory name always identifies the option. */
function calendarLabel(name: string, parent: string): { kind: string; caption: string } | undefined {
  const match = /^(\d{2})(0[1-9]|1[0-2])(\d{2})?$/.exec(name);
  if (!match) return;
  const year = 2000 + parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  if (!match[3]) return { kind: '月份', caption: `${year} 年 ${month} 月` };
  const day = parseInt(match[3], 10);
  if (name.slice(0, 4) !== parent.slice(parent.lastIndexOf('/') + 1) || !day || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return;
  return { kind: '日期', caption: `${month} 月 ${day} 日` };
}

/** Keep a floating menu aligned to the split trigger even in a horizontally scrolled breadcrumb. */
function useBreadcrumbAnchor(anchor: RefObject<HTMLDivElement>, panel: RefObject<HTMLDivElement>) {
  useLayoutEffect(() => {
    const button = anchor.current;
    const menu = panel.current;
    if (!button || !menu) return;
    if (menu.showPopover) {
      menu.setAttribute('popover', 'manual');
      menu.showPopover();
    }
    function place() {
      if (!button || !menu) return;
      const rect = button.getBoundingClientRect();
      const viewport = window.visualViewport;
      const margin = 8;
      const edge = (viewport?.offsetLeft ?? 0) + margin;
      const top = (viewport?.offsetTop ?? 0) + margin;
      const bottom = top + (viewport?.height ?? window.innerHeight) - 2 * margin;
      const width = Math.min(244, (viewport?.width ?? window.innerWidth) - 2 * margin);
      const left = Math.max(edge, Math.min(rect.left, edge + (viewport?.width ?? window.innerWidth) - 2 * margin - width));
      const above = rect.top - top - margin;
      const below = bottom - rect.bottom - margin;
      const flip = below < 155 && above > below;
      menu.dataset.side = flip ? 'above' : 'below';
      menu.style.width = `${width}px`;
      menu.style.left = `${left}px`;
      menu.style.maxHeight = `${Math.max(1, Math.min(410, flip ? above : below))}px`;
      menu.style.top = `${flip ? rect.top - menu.offsetHeight - margin : rect.bottom + margin}px`;
      menu.style.setProperty('--sibling-tip', `${Math.max(12, Math.min(width - 12, rect.right - 14 - left))}px`);
    }
    place();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
    observer?.observe(button);
    observer?.observe(menu);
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
  }, [anchor, panel]);
}

/** Load sibling directories on demand. Paging never exposes an option from a previous response. */
function SiblingChoices({ parent, path, account, kind, id, anchor, panel, takeFocus, onPick }: Pick<Props, 'parent' | 'path' | 'account'> & {
  kind: string; id: string; anchor: RefObject<HTMLDivElement>; panel: RefObject<HTMLDivElement>;
  takeFocus: boolean; onPick: (path: string) => void;
}) {
  const [page, setPage] = useState(1);
  const pageSize = 50;
  const query = useQuery({
    queryKey: ['filesystem', 'breadcrumb-siblings', account, parent, page],
    queryFn: () => filesystemApi.listDirectory(parent, true, page, pageSize),
    retry: false,
  });
  const listing = query.data;
  const prefix = parent === '/' ? '/' : `${parent}/`;
  const entries = listing?.path === parent ? listing.items.filter(entry => entry.type === 'directory' &&
    entry.path === prefix + entry.name && !['', '.', '..'].includes(entry.name) && !entry.name.includes('/')) : [];
  // A short, complete calendar listing can show the newest date first. Across pages keep backend order.
  if (kind !== '目录' && page === 1 && !listing?.has_more && entries.every(entry => calendarLabel(entry.name, parent)?.kind === kind)) {
    entries.sort((a, b) => b.name.localeCompare(a.name));
  }
  useBreadcrumbAnchor(anchor, panel);
  const shouldFocus = useRef(takeFocus);
  useLayoutEffect(() => {
    if (!shouldFocus.current || !panel.current || query.isPending) return;
    shouldFocus.current = false;
    const list = panel.current;
    (list.querySelector<HTMLElement>('[aria-current="true"]') ?? list.querySelector<HTMLElement>('button:not(:disabled)') ?? list).focus({ preventScroll: true });
  }, [panel, page, query.isPending]);

  /** Arrow keys traverse visible directories; standard Tab navigation also reaches retry and paging. */
  function moveFocus(event: KeyboardEvent) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const all = Array.from(panel.current?.querySelectorAll<HTMLButtonElement>('[data-sibling-path]') ?? []);
    if (!all.length) return;
    event.preventDefault();
    const index = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 :
      (index + (event.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length;
    all[next].focus();
  }
  function changePage(next: number) {
    shouldFocus.current = true;
    panel.current?.focus({ preventScroll: true });
    setPage(next);
  }
  const content = <div className="nfc-sibling-menu" role="group" aria-label={'同级' + kind} id={id} ref={panel} tabIndex={-1} onKeyDown={moveFocus}>
    <header><strong>切换{kind}</strong>{listing && <small>{listing.total.toLocaleString()} 个目录</small>}</header>
    {query.isPending ? <p role="status">正在读取同级目录…</p> : query.isError || listing?.path !== parent ?
      <div className="nfc-sibling-message" role="alert"><span>同级目录读取失败</span><button type="button" aria-label="重试读取同级目录"
        onClick={() => { shouldFocus.current = true; void query.refetch(); }}>重试</button></div> : <>
        <div className="nfc-sibling-options">{entries.length ? entries.map(entry => {
          const active = entry.path === path;
          return <button key={entry.path} type="button" data-sibling-path={entry.path} title={entry.path}
            aria-current={active ? 'true' : undefined} onClick={() => onPick(entry.path)}>
            <ConsoleIcon name={active ? 'folder-open' : 'folder'} size={16} /><strong>{entry.name}</strong>
            <small>{calendarLabel(entry.name, parent)?.caption}</small><span>{active && <ConsoleIcon name="check" size={15} />}</span>
          </button>;
        }) : <p role="status">此页没有可切换的目录</p>}</div>
      </>}
    {(page > 1 || listing?.has_more) && <footer><small>第 {page} 页</small>
      <button type="button" disabled={page === 1} aria-label="同级目录上一页" onClick={() => changePage(page - 1)}><ConsoleIcon name="chevron-left" size={14} /></button>
      <button type="button" disabled={!listing?.has_more || query.isError} aria-label="同级目录下一页" onClick={() => changePage(page + 1)}><ConsoleIcon name="chevron-right" size={14} /></button></footer>}
  </div>;
  // Older browsers need a portal to escape the scrolling breadcrumb's clipping boundary.
  return typeof HTMLElement !== 'undefined' && !('showPopover' in HTMLElement.prototype) && document.body
    ? createPortal(content, document.body) : content;
}

/** Keep the ancestor link and its sibling chooser as independent keyboard and touch targets. */
export function WorkspaceBreadcrumbSegment({ name, path, parent, account, current, onNavigate }: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const takeFocus = useRef(false);
  const id = useId();
  const kind = calendarLabel(name, parent)?.kind ?? '目录';
  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      if (event.target instanceof Node && !anchor.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside);
    document.addEventListener('focusin', dismissOutside);
    return () => {
      document.removeEventListener('pointerdown', dismissOutside);
      document.removeEventListener('focusin', dismissOutside);
    };
  }, [open]);
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return <div className="nfc-sibling-segment" ref={anchor} data-open={open || undefined} onKeyDown={event => {
    if (open && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <button type="button" className={'nfc-v2-breadcrumb-link' + (current ? ' nfc-path-breadcrumb-current' : ' nfc-path-breadcrumb-link')}
      title={path} aria-current={current ? 'location' : undefined} onClick={() => { setOpen(false); onNavigate(path); }}>{name}</button>
    <button className="nfc-sibling-trigger" type="button" ref={trigger} aria-expanded={open} aria-controls={open ? id : undefined}
      aria-label={`切换 ${name} 的同级${kind}`} title={'切换同级' + kind} onClick={event => {
        takeFocus.current = event?.detail === 0; setOpen(value => !value);
      }} onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        const options = panel.current?.querySelectorAll<HTMLButtonElement>('[data-sibling-path]');
        if (options?.length) options[event.key === 'ArrowDown' ? 0 : options.length - 1].focus();
        else { takeFocus.current = true; setOpen(true); }
      }}><ConsoleIcon name="chevron-down" size={13} /></button>
    {open && <SiblingChoices account={account} parent={parent} path={path} anchor={anchor} panel={panel} id={id} kind={kind}
      takeFocus={takeFocus.current} onPick={selected => { close(); if (selected !== path) onNavigate(selected); }} />}
  </div>;
}
