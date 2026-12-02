import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigationType } from 'react-router-dom';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsoleOverflowActions } from '../../components/ui/ConsoleOverflowActions';
import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import { WorkspaceSelectionReview, type RemovalReceipt } from './WorkspaceSelectionReview';
import { canQuickLook, workspaceEntryModified, workspaceEntryTypes } from './WorkspaceEntries';

import { copyExactText, copyUsingSelection, readClipboardWriter } from '../../utils/clipboard';
import { formatBytes } from '../../utils/format';
import type { DirectoryItem } from '../../types';

type CheckedFiles = Map<string, DirectoryItem>;
interface Selection { scope: string; files: CheckedFiles; receipt?: RemovalReceipt }
let renameReturn: { selection: Selection; locationKey: string; href: string } | undefined;

/** Keep checked files across pages of one directory and search, scoped to the current account. */
export function useWorkspaceFileSelection(scope: string, currentPage?: DirectoryItem[], complete = false) {
  const { key, pathname, search, state } = useLocation();
  const navigation = useNavigationType();
  const href = pathname + search;
  const explicitReturn = state?.restoreFileWorkspace === true;
  const [selection, setSelection] = useState<Selection | null>(null);
  const files = selection?.scope === scope ? selection.files : null;
  useLayoutEffect(() => {
    // Only returning to the exact originating view can recover its in-memory selection.
    const restore = currentPage && renameReturn?.selection.scope === scope && renameReturn.href === href
      && (explicitReturn || (navigation === 'POP' && renameReturn.locationKey === key)) ? renameReturn.selection : null;
    if (restore) renameReturn = undefined;
    setSelection(previous => {
      const active = restore ?? previous;
      if (!active || active.scope !== scope) return null;
      if (!currentPage || (!active.files.size && !active.receipt)) return active;
      let updated: CheckedFiles | undefined;
      const visible = new Map(currentPage.map(row => [row.path, row]));
      for (const [path, before] of active.files) {
        const row = visible.get(path);
        // A full listing proves absence; a partial page only verifies the entries it contains.
        if ((!row && !complete) || (row?.type === 'file' && before.size === row.size)) continue;
        updated ??= new Map(active.files);
        if (row?.type === 'file') updated.set(path, row);
        else updated.delete(path);
      }
      let receipt = active.receipt;
      if (receipt) {
        const row = visible.get(receipt.file.path);
        if (row ? row.type !== 'file' || row.size !== receipt.file.size || row.mtime_ns !== receipt.file.mtime_ns : complete) {
          receipt = undefined;
        } else if (!receipt.restored && updated && updated.size < active.files.size) {
          // If the listing lost other files too, keep the restored tile amongst its original neighbours.
          const originalPrefix = [...active.files.keys()].slice(0, receipt.index);
          receipt = { ...receipt, index: originalPrefix.filter(path => updated.has(path)).length };
        }
      }
      return updated || receipt !== active.receipt ? { scope, files: updated ?? active.files, receipt } : active;
    });
  }, [scope, currentPage, complete, explicitReturn, href, key, navigation]);

  /** Apply a checkbox or page range in one update, using filesystem paths as identities. */
  function change(rows: DirectoryItem[], checked: boolean) {
    setSelection(previous => {
      // A quick-look pick can start multi-select directly from ordinary browsing.
      if (!checked && previous?.scope !== scope) return previous;
      const next = new Map(previous?.scope === scope ? previous.files : undefined);
      for (const row of rows) {
        if (row.type !== 'file') continue;
        if (checked) next.set(row.path, row);
        else next.delete(row.path);
      }
      return { scope, files: next };
    });
  }
  /** Keep only the last single removal and its selection order, independent of the visible page. */
  function removeFromReview(file: DirectoryItem) {
    setSelection(previous => {
      if (previous?.scope !== scope || !previous.files.has(file.path)) return previous;
      const index = [...previous.files.keys()].indexOf(file.path);
      const next = new Map(previous.files);
      next.delete(file.path);
      return { scope, files: next, receipt: { file, index, restored: false } };
    });
  }
  /** Reinsert just the reviewed item; a stale callback may never revive an older selection. */
  function restoreRemoval(receipt: RemovalReceipt) {
    setSelection(previous => {
      if (previous?.scope !== scope || previous.receipt !== receipt || receipt.restored) return previous;
      const ordered = Array.from(previous.files);
      ordered.splice(receipt.index, 0, [receipt.file.path, receipt.file]);
      return { scope, files: new Map(ordered), receipt: { ...receipt, restored: true } };
    });
  }
  function clearReceipt(receipt: RemovalReceipt) {
    setSelection(previous => previous?.receipt === receipt ? { ...previous, receipt: undefined } : previous);
  }
  /** Keep one short-lived handoff in this tab for Back and the rename page's explicit return link. */
  function rememberForRename() {
    if (selection && files) renameReturn = { selection: { scope, files }, href, locationKey: key };
  }
  return { files, change, removeFromReview, restoreRemoval, clearReceipt, receipt: selection?.scope === scope ? selection.receipt : undefined,
    clear: () => setSelection({ scope, files: new Map() }), exit: () => setSelection(null), rememberForRename };
}

interface ListProps {
  entries: DirectoryItem[];
  selected: CheckedFiles;
  disabled: boolean;
  onCheck: (rows: DirectoryItem[], checked: boolean) => void;
  onQuickLook?: (entry: DirectoryItem) => void;
}

/** Checkboxes select files; a media filename opens quick look without changing the checks. */
export function WorkspaceSelectionList({ entries, selected, disabled, onCheck, onQuickLook }: ListProps) {
  const anchor = useRef<string>();
  const shiftPointer = useRef(false);
  const header = useRef<HTMLInputElement>(null);
  const rowId = useId();
  const files = entries.filter(row => row.type === 'file');
  const some = files.some(row => selected.has(row.path));
  const all = some && files.every(row => selected.has(row.path));
  useLayoutEffect(() => {
    if (header.current) header.current.indeterminate = some && !all;
  }, [some, all]);

  /** A range only spans selectable files on the visible page. */
  function checkFile(row: DirectoryItem, checked: boolean, shift: boolean) {
    const end = files.findIndex(file => file.path === row.path);
    const start = files.findIndex(file => file.path === anchor.current);
    if (disabled || end < 0) return;
    onCheck(shift && start >= 0 ? files.slice(Math.min(start, end), Math.max(start, end) + 1) : [row], checked);
    anchor.current = row.path;
    shiftPointer.current = false;
  }
  return <div className="nfc-file-check-list" aria-busy={disabled || undefined}>
    <div className="nfc-file-check-head">
      <input ref={header} type="checkbox" className="nfc-console-checkbox-input" aria-label="全选本页文件"
        title="全选本页文件" checked={all} disabled={disabled || !files.length}
        onChange={event => { if (!disabled) { anchor.current = undefined; onCheck(files, event.currentTarget.checked); } }} />
      <span>名称</span><span className="nfc-file-check-type">类型</span><span>大小</span><span className="nfc-file-check-time">修改时间</span>
    </div>
    <ul>{entries.map((row, index) => {
      const eligible = row.type === 'file';
      const selectedRow = eligible && selected.has(row.path);
      const kind = eligible ? mediaThumbnailKind(row.path) : undefined;
      const modified = workspaceEntryModified(row.mtime_ns);
      const id = `${rowId}-${index}`;
      const name = <><MediaThumbnail path={row.path} kind={row.type === 'directory' ? 'directory' : 'file'} size="small" />
        <strong title={row.name}>{row.name}</strong></>;
      return <li key={row.path} className="nfc-file-check-row" data-checked={selectedRow || undefined}
        data-eligible={eligible || undefined} onPointerDown={event => { shiftPointer.current = event.shiftKey; }}
        onKeyDown={event => { shiftPointer.current = event.shiftKey; }}>
        {eligible && <label className="nfc-file-check-hitbox" htmlFor={id} aria-hidden="true" />}
        {eligible ? <input id={id} type="checkbox" className="nfc-console-checkbox-input" aria-label={'选择 ' + row.name} checked={selectedRow}
          disabled={disabled} onChange={event => checkFile(row, event.currentTarget.checked,
            shiftPointer.current || (event.nativeEvent as MouseEvent).shiftKey)} /> : <span />}
        {onQuickLook && canQuickLook(row) ? <button type="button" className="nfc-file-workspace-entry-name nfc-file-check-preview"
          data-workspace-entry={row.path} aria-label={'快速查看 ' + row.name} disabled={disabled}
          onClick={() => onQuickLook(row)}>{name}</button> : <span className="nfc-file-workspace-entry-name">{name}</span>}
        <span className="nfc-file-check-type">{kind === 'image' ? '图片' : kind === 'video' ? '视频' : workspaceEntryTypes[row.type]}</span>
        <span>{row.size == null ? '—' : formatBytes(row.size)}</span>
        <span className="nfc-file-check-time">{modified ? <time dateTime={modified.iso} title={modified.label}>{modified.label.slice(5, 16)}</time> : '—'}</span>
      </li>;
    })}</ul>
  </div>;
}

interface ActionsProps {
  selected: CheckedFiles;
  directory: string;
  mobile: boolean;
  disabled: boolean;
  fileWorkspaceReturn: string;
  onClear: () => void;
  onRemove: (file: DirectoryItem) => void;
  receipt?: RemovalReceipt;
  onUndo: (receipt: RemovalReceipt) => void;
  onExpire: (receipt: RemovalReceipt) => void;
  onNavigate: () => void;
}

/** Display the exact selection handed to rename and copy its literal paths, one per line. */
export function WorkspaceSelectionActions({ selected, directory, mobile, disabled, fileWorkspaceReturn, onClear, onRemove,
  receipt, onUndo, onExpire, onNavigate }: ActionsProps) {
  const [feedback, setFeedback] = useState<{ selection: CheckedFiles; copied: boolean }>();
  const files = [...selected.values()];
  const paths = files.map(row => row.path);
  const unknown = files.filter(row => row.size == null).length;
  const bytes = files.reduce((total, row) => total + (row.size ?? 0), 0);
  const size = unknown === 0 ? formatBytes(bytes) : unknown === files.length ? '大小未知' : `${formatBytes(bytes)} · ${unknown} 项大小未知`;
  const copied = feedback?.selection === selected ? feedback.copied : undefined;
  useEffect(() => {
    if (!feedback?.copied) return;
    const timer = setTimeout(() => setFeedback(undefined), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);
  /** Preserve leading spaces and special characters while copying multiple full paths. */
  async function copy() {
    const result = await copyExactText(paths.join('\n'), {
      writer: readClipboardWriter(() => navigator.clipboard), fallback: copyUsingSelection,
    });
    setFeedback({ selection: selected, copied: result === 'copied' });
  }
  const copyButton = <ConsoleButton size="sm" disabled={disabled} onClick={() => { void copy(); }}
    leadingIcon={<ConsoleIcon name={copied ? 'check' : 'copy'} size={14} />}>{copied ? '已复制' : '复制路径'}</ConsoleButton>;
  return <footer className="nfc-file-check-actions" aria-label="所选文件操作">
    <WorkspaceSelectionReview files={files} size={size} mobile={mobile} onRemove={onRemove}
      receipt={receipt} onUndo={onUndo} onExpire={onExpire} disabled={disabled} />
    {paths.length > 0 && <div className="nfc-file-check-buttons">{!mobile && copyButton}
      {disabled ? <ConsoleButton variant="primary" size="sm" disabled>批量重命名</ConsoleButton> :
        <Link to="/rename?mode=selected" state={{ fileWorkspaceReturn, workspaceRename: { directory, paths, sizes: files.map(file => file.size ?? null) } }} onClick={onNavigate}
          className="nfc-file-check-rename">批量重命名</Link>}
      <ConsoleOverflowActions placement="top">{close => <>
        {mobile && copyButton}
        <ConsoleButton size="sm" variant="ghost" onClick={() => { close(); onClear(); }}
          leadingIcon={<ConsoleIcon name="x" size={14} />}>取消选择</ConsoleButton>
      </>}</ConsoleOverflowActions></div>}
    {copied === false && <span className="nfc-file-workspace-copy-error" role="alert">复制失败，请重试</span>}
  </footer>;
}
