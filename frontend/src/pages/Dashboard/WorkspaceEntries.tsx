import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { Ellipsis } from 'lucide-react';

import { FolderReel } from './FolderReel';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import { formatBytes, formatDateTime } from '../../utils/format';

import type { WorkspaceMenuTarget } from './WorkspaceEntryMenu';
import type { DirectoryItem } from '../../types';

export const workspaceEntryTypes = { directory: '目录', file: '文件', symlink: '链接' } as const;
const documentFormats = new Map([['md', 'Markdown'], ['pdf', 'PDF 文档'], ['txt', '文本文档']]);

/** Keep column labels and their geometry across the directory request. */
export function WorkspaceColumnHeading() {
  return <div className="nfc-file-workspace-column-head" aria-hidden="true">
    <span>名称</span><span>类型</span><span>大小</span><span>修改时间</span>
  </div>;
}

/** Present fixed-size placeholders while there is no matching listing to display. */
export function WorkspaceEntriesLoading({ list }: { list: boolean }) {
  return <div className={'nfc-file-workspace-entries nfc-file-workspace-skeleton' + (list ? ' is-list' : '')} aria-hidden="true">
    {list && <WorkspaceColumnHeading />}
    <div className="nfc-file-workspace-placeholder-rows">
      {[48, 34, 58, 45, 37, 54, 42, 51].map((width, index) => (
        <div key={index} className="nfc-file-workspace-placeholder-row">
          <span><i /><b style={{ inlineSize: width + '%' }} /></span>
          {list && <><i /><i /><i /><span /></>}
        </div>
      ))}
    </div>
  </div>;
}

/** Preview regular media files through the same endpoint as their existing thumbnails. */
export function canQuickLook(entry: DirectoryItem) {
  return entry.type === 'file' && Boolean(mediaThumbnailKind(entry.path));
}

/** Format the server mtime in local time, keeping missing values distinct from real dates. */
export function workspaceEntryModified(mtime?: number) {
  if (!mtime || !Number.isFinite(mtime)) return undefined;
  const date = new Date(mtime / 1e6);
  if (!Number.isFinite(date.getTime())) return undefined;
  const iso = date.toISOString();
  return { iso, label: formatDateTime(iso) };
}

interface WorkspaceEntriesProps {
  entries: DirectoryItem[];
  list: boolean;
  pending: boolean;
  selectedPath: string | null;
  returnedPath?: string;
  selectedRef: RefObject<HTMLButtonElement>;
  openOnClick: boolean;
  quickLookEnabled: boolean;
  desktop?: boolean;
  directorySummaries?: ReadonlyMap<string, { contents: string; size: string }>;
  onMenu?: (menu: WorkspaceMenuTarget) => void;
  onOpen: (path: string) => void;
  onSelect: (entry: DirectoryItem) => void;
  onInspect: (entry: DirectoryItem, trigger?: HTMLButtonElement) => void;
  onQuickLook: (entry: DirectoryItem, trigger?: HTMLButtonElement) => void;
}

/** Preserve suffixes while leaving original file names intact for navigation and copying. */
export function FileName({ name }: { name: string }) {
  const suffix = name.length >= 16 && name.match(/(?:[0-9]{4,6}|.{2,3})\.[^.]{1,6}$/u)?.[0];
  return suffix ? <strong className="paper-file-name"><span>{name.slice(0, -suffix.length)}</span>{suffix}</strong> : <strong>{name}</strong>;
}

export function EntryThumbnail({ entry, cover = false }: { entry: DirectoryItem; cover?: boolean }) {
  const directory = entry.type === 'directory';
  const ext = entry.type === 'file' && !canQuickLook(entry) ? entry.name.match(/\.([a-z0-9]{1,4})$/i)?.[1].toUpperCase() : undefined;
  return <span className="paper-file-thumb" data-kind={directory ? 'folder' : mediaThumbnailKind(entry.path)} data-extension={ext} aria-hidden="true">
    <MediaThumbnail path={entry.path} kind={directory ? 'directory' : 'file'} size={cover ? 'cover' : 'small'} />
    {directory && <FolderReel path={entry.path} />}
  </span>;
}

/** Use the same selection and directory navigation semantics in both presentation modes. */
export function WorkspaceEntries({ entries, list, pending, selectedPath, selectedRef, returnedPath, openOnClick,
  quickLookEnabled, desktop = false, directorySummaries, onMenu, onOpen, onSelect, onInspect, onQuickLook }: WorkspaceEntriesProps) {
  const held = useRef<{ trigger: HTMLButtonElement; x: number; y: number; timer: ReturnType<typeof setTimeout> }>();
  const suppress = useRef<HTMLButtonElement>();
  function cancelPress() {
    const press = held.current;
    if (!press) return;
    clearTimeout(press.timer);
    press.trigger.removeAttribute('data-holding');
    held.current = undefined;
  }
  useEffect(() => cancelPress, []);
  const groups = [
    { label: '目录', rows: entries.filter(entry => entry.type === 'directory') },
    { label: '文件', rows: entries.filter(entry => entry.type !== 'directory') },
  ].filter(group => group.rows.length);
  const orderedEntries = groups.flatMap(group => group.rows);

  /** Arrow keys follow the rendered order, including the boundary between folders and files. */
  function browseRows(event: KeyboardEvent<HTMLButtonElement>, entry: DirectoryItem) {
    if (onMenu && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
      event.preventDefault();
      const trigger = event.currentTarget, box = trigger.getBoundingClientRect();
      onMenu({ entry, trigger, x: box.left + 40, y: box.top + 20 });
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Enter' && entry.type === 'directory') {
      event.preventDefault();
      onOpen(entry.path);
    } else if (event.key === ' ' && quickLookEnabled && canQuickLook(entry)) {
      event.preventDefault();
      onQuickLook(entry, event.currentTarget);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      const next = orderedEntries[orderedEntries.indexOf(entry) + offset];
      if (!next) return;
      const rows = event.currentTarget.closest('.nfc-file-workspace-entries')
        ?.querySelectorAll<HTMLButtonElement>('button[data-workspace-entry]');
      const target = Array.from(rows ?? []).find(row => row.dataset.workspaceEntry === next.path);
      if (!target || target.disabled) return;
      onSelect(next);
      target.focus({ preventScroll: true });
      target.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    }
  }

  return <div className={'nfc-file-workspace-entries' + (list ? ' is-list' : '')} aria-busy={pending || undefined}>
    {list && <WorkspaceColumnHeading />}
    {groups.map(({ label, rows }) => <section key={label} aria-label={label}>
      <h2 className="nfc-file-workspace-group-title">{label}<span>{rows.length.toLocaleString()} 项</span></h2>
      <ul className="nfc-file-workspace-group-list" aria-label={label + '列表'}>
        {rows.map(entry => {
          const directory = entry.type === 'directory';
          const selected = selectedPath === entry.path;
          const modified = workspaceEntryModified(entry.mtime_ns);
          const summary = directorySummaries?.get(entry.path);
          const documentFormat = entry.type === 'file' && entry.name.includes('.')
            ? documentFormats.get(entry.name.split('.').at(-1)?.toLowerCase() ?? '') : undefined;
          const size = summary?.size ?? (entry.size == null ? undefined : formatBytes(entry.size));
          return <li key={entry.path}>
            <button type="button" title={entry.path} aria-pressed={selected} data-kind={entry.type}
              data-workspace-entry={entry.path}
              data-returned-folder={returnedPath === entry.path || undefined}
              aria-keyshortcuts={quickLookEnabled && canQuickLook(entry) ? 'Space' : undefined}
              disabled={pending} ref={selected ? selectedRef : undefined}
              onContextMenu={event => {
                if (!onMenu) return;
                event.preventDefault();
                cancelPress();
                onMenu({ entry, trigger: event.currentTarget, x: event.clientX, y: event.clientY });
              }}
              onPointerDown={event => {
                cancelPress();
                suppress.current = undefined;
                if (!onMenu || !event.isPrimary || event.pointerType === 'mouse' || event.button !== 0) return;
                const { currentTarget: trigger, clientX: x, clientY: y } = event;
                trigger.dataset.holding = 'true';
                held.current = { trigger, x, y, timer: setTimeout(() => {
                  cancelPress();
                  suppress.current = trigger;
                  if (trigger.isConnected) onMenu({ entry, trigger, x, y });
                }, 340) };
              }}
              onPointerMove={event => {
                const active = held.current;
                if (active && Math.hypot(event.clientX - active.x, event.clientY - active.y) > 7) cancelPress();
              }}
              onPointerCancel={cancelPress} onPointerUp={cancelPress} onPointerLeave={cancelPress}
              onClick={event => {
                if (event?.currentTarget && suppress.current === event.currentTarget) { suppress.current = undefined; return; }
                const thumb = (event?.target as Element | undefined)?.closest?.('.paper-file-thumb');
                if ((openOnClick || thumb) && quickLookEnabled && canQuickLook(entry)) onQuickLook(entry, event.currentTarget);
                else onInspect(entry, event?.currentTarget);
              }}
              onDoubleClick={directory ? () => onOpen(entry.path) : quickLookEnabled && canQuickLook(entry)
                ? event => onQuickLook(entry, event.currentTarget) : undefined}
              onKeyDown={event => browseRows(event, entry)}>
              <span className="nfc-file-workspace-entry-name">
                <EntryThumbnail entry={entry} cover={!list} />
                <span><FileName name={entry.name} /><small data-entry-description={Boolean(summary || documentFormat) || undefined}>
                  {summary?.contents ?? (desktop && list ? documentFormat : undefined) ?? size ?? workspaceEntryTypes[entry.type]}
                </small></span>
              </span>
              {list && <>
                <span className="nfc-file-workspace-entry-kind">{documentFormat ?? (entry.type === 'file' && canQuickLook(entry) ? mediaThumbnailKind(entry.path) === 'image' ? '图片' : '视频' : workspaceEntryTypes[entry.type])}</span>
                <span className="nfc-file-workspace-entry-size">{size ?? '—'}</span>
                <span className="nfc-file-workspace-entry-time">{modified ?
                  <time dateTime={modified.iso} title={modified.label}>{modified.label.slice(0, 10)}{' '}<span>{modified.label.slice(11, 16)}</span></time> : '—'}</span>
              </>}
              {(directory || (openOnClick && quickLookEnabled && canQuickLook(entry))) &&
                <ConsoleIcon className="nfc-file-workspace-entry-open" name="chevron-right" size={15} />}
            </button>
            {onMenu && list && !directory && <button type="button" className="paper-entry-options" disabled={pending}
              aria-label={'更多操作 ' + entry.name} onClick={event => {
                const trigger = event.currentTarget, rect = trigger.getBoundingClientRect();
                onMenu({ entry, trigger, x: rect.right - 220, y: rect.bottom });
              }}><Ellipsis size={17} /></button>}
          </li>;
        })}
      </ul>
    </section>)}
  </div>;
}
