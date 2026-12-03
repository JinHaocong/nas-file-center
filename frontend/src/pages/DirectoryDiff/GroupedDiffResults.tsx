import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon, type ConsoleIconName } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { getPaginationState } from '../../components/ui/paginationModel';

import type { DirectoryDiffResponse, DirectoryDiffRow } from '../../api/domain';
import { directoryDiffRowLabel, filterDirectoryDiffRows, formatDirectoryDiffSize, type DirectoryDiffFilterMode } from '../../utils/directoryDiffSafety';

const primaryFilters = [
  ['differences', '全部差异'], ['only_a', '仅 A 有'], ['only_b', '仅 B 有'], ['size_different', '大小不同'],
] as const;
const otherFilters = [
  ['all', '全部路径'], ['type_mismatch', '类型不同'], ['unverified', '大小相同待校验'], ['verified', '已做 SHA256 校验'],
] as const;
const labels = {
  only_a: '仅 A 有', only_b: '仅 B 有', size_different: '大小不同', type_mismatch: '类型不同',
  same_size_unverified: '待校验', both_directories: '双方都有', content_same: 'SHA256 相同', content_different: 'SHA256 不同',
} as const;
type Outcome = keyof typeof labels;
interface Folder { path: string; rows: DirectoryDiffRow[]; counts: Map<Outcome, number> }
const rowsPerPage = 3;

/** Group every filtered path by its literal parent; the empty key contains entries directly under A/B. */
function groupFolders(rows: readonly DirectoryDiffRow[]): Folder[] {
  const folders = new Map<string, Folder>();
  for (const row of rows) {
    const slash = row.relative_path.lastIndexOf('/');
    const path = slash < 0 ? '' : row.relative_path.slice(0, slash);
    let folder = folders.get(path);
    if (!folder) {
      folder = { path, rows: [], counts: new Map() };
      folders.set(path, folder);
    }
    const outcome = row.verification ?? row.status;
    folder.rows.push(row);
    folder.counts.set(outcome, (folder.counts.get(outcome) ?? 0) + 1);
  }
  // Bring the largest discrepancy into view first; retain server order for equally sized folders.
  return [...folders.values()].sort((left, right) => right.rows.length - left.rows.length);
}

/** A missing side, a real directory, and a zero-byte file have distinct representations. */
function sideLabel(kind: DirectoryDiffRow['kind_a'], size: DirectoryDiffRow['size_a']) {
  if (!kind) return <span className="nfc-diff-absent" aria-label="缺失">—</span>;
  return kind === 'directory' ? '目录' : formatDirectoryDiffSize(size);
}

/** Select a compact icon for the filename while using both server-side kinds for the comparison. */
function fileIcon(row: DirectoryDiffRow): ConsoleIconName {
  if (row.kind_a === 'directory' || row.kind_b === 'directory') return 'folder';
  return /\.(?:jpe?g|png|gif|avif|webp|heic|tiff?)$/i.test(row.relative_path) ? 'image' : 'file-text';
}

interface VerificationProps {
  verifyingPath: string | null;
  canVerify: (row: DirectoryDiffRow) => boolean;
}

/** Keep the disclosure button mounted and remember this folder's page while it is folded. */
function DiffFolder({ folder, initiallyOpen, pendingReview, verifyingPath, canVerify, onVerify }: VerificationProps & {
  folder: Folder; initiallyOpen: boolean; pendingReview: boolean;
  onVerify: (row: DirectoryDiffRow, button: HTMLButtonElement) => void;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  const [page, setPage] = useState(1);
  const bodyId = useId();
  const fold = useRef<HTMLButtonElement>(null);
  const slash = folder.path.lastIndexOf('/');
  const parent = slash < 0 ? '' : folder.path.slice(0, slash);
  const name = folder.path.slice(slash + 1) || '根目录';
  const fullName = folder.path || '根目录';
  const pages = getPaginationState(page, rowsPerPage, folder.rows.length);
  const entries = [...folder.counts.entries()];
  const [outcome, count] = entries[0];
  const uniform = entries.length === 1;
  const pending = folder.counts.get('same_size_unverified') ?? 0;
  const completed = pendingReview ? folder.rows.length - pending : 0;
  const reviewSummary = completed ? `待校验 ${pending.toLocaleString()} 项 · 本次已校验 ${completed.toLocaleString()} 项` : null;
  const summary = reviewSummary ?? entries.map(([key, n]) => `${labels[key]} ${n.toLocaleString()} 项`).join('，');
  const visiblePage = folder.rows.slice((pages.current - 1) * rowsPerPage, pages.current * rowsPerPage);
  /** Keep touch and keyboard focus on the same header when its rows collapse. */
  function toggle() {
    setOpen(!open);
    fold.current?.focus({ preventScroll: true });
  }
  return <section className="nfc-diff-folder" data-open={open || undefined}>
    <h3><button type="button" ref={fold} className="nfc-diff-fold" data-diff-folder={folder.path}
      aria-expanded={open} aria-controls={bodyId} aria-label={`${fullName}，${summary}`} onClick={toggle}>
      <ConsoleIcon name="chevron-right" size={15} className="nfc-diff-chevron" />
      <span className="nfc-diff-folder-icon"><ConsoleIcon name={open ? 'folder-open' : 'folder'} size={18} /></span>
      <span className="nfc-diff-folder-name" title={fullName}>{parent && <small>{parent} /</small>}<strong>{name}</strong></span>
      <span className="nfc-diff-outcome" data-tone={uniform && !reviewSummary ? outcome : 'mixed'} title={summary}>
        {reviewSummary ?? (uniform ? `${labels[outcome]} ${count.toLocaleString()} 项` : `${folder.rows.length.toLocaleString()} 项 · ${entries.length} 种结果`)}
      </span>
    </button></h3>
    <div id={bodyId} hidden={!open} className="nfc-diff-folder-body">{open && <>
      <table className="nfc-diff-folder-table" aria-label={fullName + '目录对照'}>
        <thead><tr><th scope="col">文件名</th><th scope="col">目录 A</th><th scope="col">目录 B</th></tr></thead>
        <tbody>{visiblePage.map(row => {
          const inlineResult = pendingReview && row.verification;
          const label = inlineResult ? directoryDiffRowLabel({ ...row, verification: undefined }) : directoryDiffRowLabel(row);
          const control = canVerify(row) && <ConsoleButton variant="ghost" size="sm"
            loading={verifyingPath === row.relative_path} disabled={Boolean(inlineResult) || verifyingPath !== null}
            aria-label={inlineResult ? undefined : 'SHA256 校验 ' + row.relative_path}
            onClick={event => onVerify(row, event.currentTarget)}>SHA256 校验</ConsoleButton>;
          return <tr data-diff-path={row.relative_path} key={row.relative_path}>
            <td><div className="nfc-diff-file-name"><ConsoleIcon name={fileIcon(row)} size={15} />
              <CodePath value={row.relative_path} displayValue={row.relative_path.slice(row.relative_path.lastIndexOf('/') + 1)} />
            </div>{(!uniform || row.status === 'same_size_unverified') && <small className="nfc-diff-row-outcome"
              data-pending-review={pendingReview || undefined}>
              {pendingReview ? <span className="nfc-diff-verification-slot" aria-hidden={inlineResult ? true : undefined}>{label}{control}</span>
                : <>{label}{control}</>}
              {inlineResult && <span className="nfc-diff-outcome nfc-diff-inline-result" data-tone={inlineResult} role="status">
                {directoryDiffRowLabel(row)}
              </span>}
            </small>}</td>
            <td>{sideLabel(row.kind_a, row.size_a)}</td><td>{sideLabel(row.kind_b, row.size_b)}</td>
          </tr>;
        })}</tbody>
      </table>
      {folder.rows.length > rowsPerPage && <nav aria-label={fullName + '组内分页'} className="nfc-diff-folder-pages">
        <span aria-live="polite">显示 {pages.start}–{pages.end} 项，共 {folder.rows.length.toLocaleString()} 项</span><div>
          <button type="button" disabled={pages.current <= 1} aria-label={fullName + '上一页'} onClick={() => setPage(pages.current - 1)}><ConsoleIcon name="chevron-left" size={14} /></button>
          <button type="button" disabled={pages.current >= pages.pages} aria-label={fullName + '下一页'} onClick={() => setPage(pages.current + 1)}><ConsoleIcon name="chevron-right" size={14} /></button>
        </div></nav>}
    </>}</div>
  </section>;
}

/** Advance to the next verification on the current folder page, or its disclosure. */
function nextVerificationFocus(row: HTMLTableRowElement) {
  for (let next = row.nextElementSibling; next; next = next.nextElementSibling) {
    const button = next.querySelector<HTMLButtonElement>('.nfc-diff-row-outcome button:not(:disabled)');
    if (button) return button;
  }
  return row.closest('.nfc-diff-folder')?.querySelector<HTMLButtonElement>('.nfc-diff-fold');
}

/** Filter and paginate one complete, bounded comparison snapshot. CSV always uses every matching row. */
export function GroupedDiffResults({ report, verifyingPath, canVerify, onVerify, exportCsv }: VerificationProps & {
  report: DirectoryDiffResponse; exportCsv: (rows: readonly DirectoryDiffRow[]) => void;
  onVerify: (row: DirectoryDiffRow, hasInlineFeedback: () => boolean) => void;
}) {
  const [filter, setFilter] = useState<DirectoryDiffFilterMode>('differences');
  const [pendingPaths, setPendingPaths] = useState<ReadonlySet<string> | null>(null);
  const currentPendingPaths = useRef(pendingPaths);
  const [groupPage, setGroupPage] = useState(1);
  const [groupSize, setGroupSize] = useState(20);
  const views = useMemo(() => {
    const all = [...primaryFilters, ...otherFilters];
    return Object.fromEntries(all.map(([key]) => [key, filterDirectoryDiffRows(report.items, key)])) as Record<DirectoryDiffFilterMode, DirectoryDiffRow[]>;
  }, [report.items]);
  const visible = views[filter];
  // Start with the actual pending filter, then retain these paths while their verification results arrive.
  const displayed = useMemo(() => pendingPaths ? report.items.filter(row => pendingPaths.has(row.relative_path)) : visible,
    [pendingPaths, report.items, visible]);
  const completed = pendingPaths ? displayed.length - visible.length : 0;
  const groups = useMemo(() => groupFolders(displayed), [displayed]);
  const pages = getPaginationState(groupPage, groupSize, groups.length);
  const first = (pages.current - 1) * groupSize;
  const isPrimary = primaryFilters.some(([key]) => key === filter);
  const more = useRef<HTMLDetailsElement>(null);
  const verifyFocus = useRef<{ button: HTMLButtonElement; row: HTMLTableRowElement | null } | null>(null);
  useLayoutEffect(() => {
    const origin = verifyFocus.current;
    if (verifyingPath || !origin) return;
    verifyFocus.current = null;
    const { button, row } = origin;
    // Native disabled buttons can lose focus during the request. Only restore focus if the reader hasn't moved it.
    if (document.activeElement !== document.body && document.activeElement !== button) return;
    const target = button.isConnected && !button.disabled ? button : (row?.isConnected ? nextVerificationFocus(row) : undefined)
      ?? more.current?.querySelector('summary');
    target?.focus({ preventScroll: true });
  }, [verifyingPath, report.items]);
  /** Capture the actual keyboard trigger before a verification can remove it from the current filter. */
  function verify(row: DirectoryDiffRow, button: HTMLButtonElement) {
    if (button && document.activeElement === button) verifyFocus.current = { button, row: button.closest('tr') };
    onVerify(row, () => currentPendingPaths.current?.has(row.relative_path) === true);
  }
  /** Return focus to the disclosure after a select change, and reset the group page. */
  function selectFilter(next: DirectoryDiffFilterMode) {
    if (more.current?.open) {
      more.current.open = false;
      more.current.querySelector('summary')?.focus({ preventScroll: true });
    }
    if (next !== filter) {
      const paths = next === 'unverified' ? new Set(views.unverified.map(row => row.relative_path)) : null;
      // The reply can land after a filter change, so choose its feedback using the current view.
      currentPendingPaths.current = paths;
      setPendingPaths(paths);
      setFilter(next);
    }
    setGroupPage(1);
  }
  return <section className="nfc-diff-results" aria-label="分组差异结果">
    <header><h2><ConsoleIcon name="git-compare" size={17} />目录差异结果</h2><small aria-live="polite">
      {groups.length.toLocaleString()} 个目录 · {completed
        ? `待校验 ${visible.length.toLocaleString()} 项 · 本次已校验 ${completed.toLocaleString()} 项`
        : `${visible.length.toLocaleString()} ${isPrimary || filter === 'type_mismatch' ? '项差异' : '项路径'}`}
    </small></header>
    <div className="nfc-diff-tools"><div className="nfc-diff-filters" role="group" aria-label="筛选差异类型">
      {primaryFilters.map(([key, label]) => <button type="button" key={key} data-diff-filter={key}
        aria-pressed={filter === key} onClick={() => selectFilter(key)}>{label} <b>{views[key].length.toLocaleString()}</b></button>)}
    </div><div className="nfc-diff-extra-actions">
      <details ref={more} className="nfc-diff-more-tools" onKeyDown={event => {
        if (event.key === 'Escape' && event.currentTarget.open) {
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus({ preventScroll: true });
        }
      }} onBlur={event => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
      }}><summary aria-label="其他筛选与导出" title="其他筛选与导出">
        <ConsoleIcon name="sliders" size={15} />{!isPrimary && <span>{otherFilters.find(([key]) => key === filter)?.[1]}</span>}
      </summary><div>
        <select value={isPrimary ? '' : filter} aria-label="其他筛选" onChange={event => selectFilter(event.target.value as DirectoryDiffFilterMode)}>
          <option value="" disabled>其他筛选</option>
          {otherFilters.map(([key, label]) => <option key={key} value={key}>{label}（{views[key].length}）</option>)}
        </select>
        <ConsoleButton size="sm" variant="ghost" disabled={!visible.length} leadingIcon={<ConsoleIcon name="arrow-down" size={14} />}
          title={`导出当前筛选 CSV（${visible.length} 项）`} aria-label={`导出当前筛选 CSV（${visible.length} 项）`} onClick={() => exportCsv(visible)} />
      </div></details>
    </div></div>
    {displayed.length ? <div key={filter}>{groups.slice(first, first + groupSize).map((folder, i) => <DiffFolder key={folder.path}
      folder={folder} initiallyOpen={!i} pendingReview={filter === 'unverified'} verifyingPath={verifyingPath}
      canVerify={canVerify} onVerify={verify} />)}</div> :
      <ConsoleEmpty title={filter === 'differences' ? '没有已确认的差异' : '当前筛选没有对应文件或目录'}
        description={filter === 'differences' && views.unverified.length ? `${views.unverified.length} 项大小相同，可逐项核验文件内容。` : undefined}
        action={filter !== 'all' && !!report.total && <ConsoleButton size="sm" onClick={() => selectFilter(views.unverified.length && filter === 'differences' ? 'unverified' : 'all')}>
          {views.unverified.length && filter === 'differences' ? '查看待校验' : '查看全部路径'}</ConsoleButton>} />}
    {groups.length > groupSize && <ConsolePagination page={pages.current} pageSize={groupSize} total={groups.length} pageSizes={[10, 20, 50]}
      onChange={(next, size) => { setGroupPage(next); setGroupSize(size); }} />}
  </section>;
}
