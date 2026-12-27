import React, { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { TaskProgress } from '../../components/tasks/TaskProgress';
import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { ConsoleSheet } from '../../components/ui/ConsoleSheet';
import { DataPanel } from '../../components/ui/DataPanel';
import { MediaThumbnail, mediaThumbnailKind, ThumbnailSwitch } from '../../components/ui/MediaThumbnail';
import { commonDirectoryPrefix, PathPrefixDisclosure, usePathPrefix } from '../../components/ui/PathPrefixDisclosure';
import { ResponsiveDataView } from '../../components/ui/ResponsiveDataView';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { OrganizerCurrentStructure } from './OrganizerCurrentStructure';
import { OrganizerConflictCompare, type ConflictComparisonPair } from './OrganizerConflictCompare';
import { OrganizerResultDates } from './OrganizerResultDates';
import { OrganizerStructure } from './OrganizerStructure';

import { getStructuredApiError } from '../../api/errors';
import {
  mediaOrganizerBatchApi, type MediaBatchConflict, type MediaBatchConflictRecheck, type MediaBatchOutcome,
  type MediaBatchPreview, type MediaBatchPreviewUnit, type MediaBatchResult, type MediaBatchResultFilter, type MediaBatchResultItem,
  type ConflictImageSide, type MediaConflictEntry, type OrganizerJobId,
} from '../../api/mediaOrganizerBatch';

import { useDisplayPreferences } from '../../contexts/DisplayPreferencesContext';
import { useResponsive } from '../../hooks/useResponsive';
import { formatBytes } from '../../utils/format';

const panelClass = 'nfc-v2-batch-media-panel nfc-v2-batch-organizer-report';
const previewLabels = {
  ready: '待整理', blocked: '冲突', skipped: '无需处理', already_organized: '已整理',
  needs_assignment: '待确认归属',
};
const previewTones = {
  ready: 'ready', blocked: 'partial', skipped: 'skipped', already_organized: 'completed',
  needs_assignment: 'partial',
} satisfies Record<MediaBatchPreviewUnit['status'], string>;
const conflictLabels: Readonly<Record<string, string>> = {
  target_path_exists: '目标路径已存在',
  target_directory_exists: '目标目录已存在',
  existing_bucket_name_requires_review: '发现占用目标的旧分类目录',
  legacy_numbered_bucket_requires_review: '发现需要检查的编号分类目录',
};
const outcomes = {
  success: { label: '成功', tone: 'completed' },
  skipped: { label: '跳过', tone: 'skipped' },
  conflict: { label: '冲突', tone: 'partial' },
  failed: { label: '失败', tone: 'failed' },
} satisfies Record<MediaBatchOutcome, { label: string; tone: string }>;
const resultStatuses: readonly MediaBatchOutcome[] = ['success', 'skipped', 'conflict', 'failed'];
const mappingKindLabels = { P: '图片', V: '视频', Other: '其他', Directory: '目录' };
const recycleLabels = { url_shortcut: '网络快捷方式', links_only: '纯链接文本', promotion: '推广文本', text_file: 'TXT 文本文件' };

type OpenUnitDetails = (row: MediaBatchPreviewUnit, opener: HTMLButtonElement) => void;
type ConflictDirection = -1 | 1;
type ComparisonReturn = { atUnit: string; unit: string; direction: ConflictDirection; page: number };

/** Older previews may only name the destination. Never guess the source from the folder. */
function PreviewConflict({ row, conflict, previewId }: {
  row: MediaBatchPreviewUnit;
  conflict: MediaBatchPreviewUnit['conflicts'][number];
  previewId: OrganizerJobId;
}) {
  const { showThumbnails } = useDisplayPreferences();
  const [side, setSide] = useState<ConflictImageSide>();
  const opener = useRef<HTMLButtonElement | null>(null);
  const target = conflict.target ?? conflict.directory;
  const source = 'source' in conflict && typeof conflict.source === 'string' ? conflict.source : undefined;
  const image = (path?: string): MediaConflictEntry | undefined =>
    path?.startsWith('/') && mediaThumbnailKind(path) === 'image' ? { path, name: unitName(path), type: 'file' } : undefined;
  const from = image(source);
  const to = image(conflict.target);
  const pair = showThumbnails && conflict.reason === 'target_path_exists' && from && to
    ? { source: from, target: to } : undefined;
  const reason = conflictLabels[conflict.reason] ?? conflict.reason;
  if (!pair) return <div className="nfc-v2-batch-error">
    <span>{reason}</span>
    {source && <CodePath value={source} />}
    {target && <CodePath value={target} />}
    {!!conflict.existing?.length && <small>{conflict.existing.join('、')}</small>}
  </div>;

  function open(next: ConflictImageSide, button: HTMLButtonElement) {
    opener.current = button;
    setSide(next);
  }
  return <div className="nfc-paper-conflict">
    <div className="nfc-organizer-result-conflict-note">
      <ConsoleIcon name="info" size={18} />
      <div><strong>{reason}</strong><p>整理时将跳过此目录，两个文件均保留在原位。</p></div>
    </div>
    <div className="nfc-organizer-conflict-pair">
      <ConflictEntry role="source" entry={pair.source} unit={row.unit} onCompare={open} />
      <ConflictEntry role="target" entry={pair.target} unit={row.unit} onCompare={open} />
    </div>
    {side && <OrganizerConflictCompare job={previewId} unit={row.unit} pair={pair} covers initialSide={side}
      navigation={{ position: 1, total: 1 }} loading={false}
      returnFocus={() => opener.current} onClose={() => setSide(undefined)} />}
  </div>;
}

/** Render each unit's destinations, reasons and detail actions in either layout. */
function PreviewUnitDetails({ row, onDetails, groupsShown = false, previewId }: {
  previewId: OrganizerJobId;
  row: MediaBatchPreviewUnit; onDetails: OpenUnitDetails; groupsShown?: boolean;
}) {
  const reason = ['blocked', 'needs_assignment', 'skipped'].includes(row.status) ? row.reason : null;
  const showGroups = !groupsShown && row.groups.length > 0;
  if (!showGroups && !row.conflicts.length && !reason && !row.loose_id) return null;

  return (
    <div className="nfc-v2-batch-organizer-unit-detail">
      {showGroups && <details className="nfc-organizer-destinations">
        <summary>查看全部目标分类（{row.groups.length.toLocaleString()}）</summary>
        <OrganizerDestinations groups={row.groups} />
      </details>}
      {row.conflicts.length > 0 ? row.conflicts.map((conflict, index) => (
        <PreviewConflict key={index} row={row} conflict={conflict} previewId={previewId} />
      )) : reason && <p>{reason}</p>}
      {row.loose_id && (
        <ConsoleButton size="sm" variant="secondary" onClick={event => onDetails(row, event.currentTarget)}>
          查看散件并选择归属
        </ConsoleButton>
      )}
    </div>
  );
}

/** Keep the full destination list available below the compact structure preview. */
function OrganizerDestinations({ groups }: { groups: MediaBatchPreviewUnit['groups'] }) {
  return <ul className="nfc-organizer-destinations">
    {groups.map(group => (
      <li key={group.destination}>
        <div><strong>{group.name}</strong><small>{group.count.toLocaleString()} 个 · {formatBytes(group.bytes)}</small></div>
        <CodePath value={group.destination} />
      </li>
    ))}
  </ul>;
}

/** Name the actual media present without synthesizing a filename or destination. */
function unitMediaLabel(row: MediaBatchPreviewUnit) {
  if (row.recycle_reason) return recycleLabels[row.recycle_reason];
  if (row.operation === 'cleanup_empty_media_bucket') return '清理旧空桶';
  if (row.operation === 'promote_repeated_archive_children') {
    if (row.sample_moves?.some(move => move.kind !== 'Directory')) {
      return `整体上提 ${row.needed_moves.toLocaleString()} 项内容`;
    }
    return `整体上提 ${row.needed_moves.toLocaleString()} 个子目录`;
  }
  const counts = [];
  if (row.totals.P) counts.push(`${row.totals.P.toLocaleString()} 张图片`);
  if (row.totals.V) counts.push(`${row.totals.V.toLocaleString()} 段视频`);
  if (row.totals.Other) counts.push(`${row.totals.Other.toLocaleString()} 个其他文件`);
  return counts.join(' · ') || '0 个文件';
}

/** Describe the proposed layout in the newly revealed list using the unit's actual plan. */
function unitLayoutLabel(row: MediaBatchPreviewUnit) {
  const media = unitMediaLabel(row);
  if (row.status !== 'ready' || row.recycle_reason) return media;
  if (row.groups.length) {
    const photosOnly = row.groups.every(group => /^P(?:_\d+)? \[/.test(group.name));
    return `${media} · 整理成 ${row.groups.length.toLocaleString()} 个${photosOnly ? '图片桶' : '分类桶'}`;
  }
  return row.operation === 'flatten_pure_media' ? `${media}在作品根目录编号` : media;
}

/** Preserve the complete unit path for inspection while keeping gallery captions readable. */
function unitName(path: string) {
  return path.split('/').filter(Boolean).pop() ?? path;
}

/** Render the selected unit using only paths reported by its verified preview. */
function UnitInspection({ row, previewId, onDetails, onClose, closeDisabled }: {
  row: MediaBatchPreviewUnit;
  previewId: OrganizerJobId;
  onDetails: OpenUnitDetails;
  onClose?: () => void;
  closeDisabled: boolean;
}) {
  const complete = row.total_proposals <= 5 && row.total_proposals === row.sample_moves?.length;
  const samples = row.sample_moves?.filter(move => move.source !== move.target).slice(0, complete ? 5 : 3) ?? [];
  const paths = usePathPrefix(commonDirectoryPrefix(samples.flatMap(move => [move.source, move.target])));
  const archiveLift = row.operation === 'promote_repeated_archive_children';
  const hasFacts = row.status === 'ready' && !row.recycle_reason && samples.length > 0;
  const compactStructure = hasFacts && row.groups.length > 0 && row.groups.length <= 4 &&
    !row.wrapper_cleanup_count && !row.preserved_directory_paths?.length && !archiveLift;
  const mappingAction = row.mapping_id && (
    <ConsoleButton size="sm" variant="ghost" onClick={event => onDetails(row, event.currentTarget)}>
      查看完整映射（{row.total_proposals.toLocaleString()}）
    </ConsoleButton>
  );
  const organized = row.status === 'already_organized';
  return (
    <section className="nfc-unit-inspection" aria-label="所选目录整理详情" id="organizer-unit-inspection">
      <header className="nfc-organizer-inspection-header">
        <div>
          <h3 title={row.unit}>{unitName(row.unit)}</h3>
          <p>
            <span>{unitMediaLabel(row)}</span>
            {row.recycle_reason ? <span>移入极空间回收站</span> : archiveLift
              ? <span>保留子目录内部结构</span>
              : row.total_bytes !== undefined && <span>{formatBytes(row.total_bytes)}</span>}
          </p>
        </div>
        <div className="nfc-organizer-inspection-actions">
          <StatusBadge status={previewTones[row.status]} label={row.recycle_reason ? '待回收' : previewLabels[row.status]} />
          {onClose && <button className="nfc-file-workspace-icon" type="button" aria-label="关闭整理详情"
            onClick={onClose} disabled={closeDisabled}>
            <ConsoleIcon name="x" size={16} />
          </button>}
        </div>
      </header>
      {organized ? <OrganizerCurrentStructure previewId={previewId} unit={row.unit} cursor={row.contents_cursor} /> : <>
      {compactStructure ? <div className="nfc-paper-groups">
        {row.groups.map(group => <div key={group.destination}>
          <ConsoleIcon name={group.kind === 'P' ? 'image' : group.kind === 'V' ? 'play' : 'folder'} size={19} />
          <div><strong>{group.kind ? mappingKindLabels[group.kind] : '目标分类'}</strong>
            <span>{group.count.toLocaleString()} {group.kind === 'P' ? '张' : '个'}</span>
            <small title={group.destination}>{group.name}/</small></div>
        </div>)}
      </div> : <OrganizerStructure unit={row} previewId={previewId} />}
      {samples.length > 0 && <section className="nfc-organizer-path-samples">
        <div className="nfc-organizer-path-samples-heading">
          <h4>{archiveLift ? '目录上提示例' : complete ? '路径变化' : '路径变化示例'}</h4>
          {mappingAction}
        </div>
        <div className="nfc-organizer-sample-list">
          <PathPrefixDisclosure {...paths} compact />
          <div className="nfc-paper-map-heading" aria-hidden="true"><span>整理前</span><span>整理后</span><span>大小</span></div>
          <ul aria-label="源路径与目标路径">
            {samples.map(sample => (
              <li className="nfc-organizer-sample-row" key={sample.source}>
                <CodePath value={sample.source} displayValue={paths.displayPath(sample.source)} />
                <ConsoleIcon className="nfc-organizer-sample-arrow" name="arrow-right" size={13} />
                <CodePath value={sample.target} displayValue={paths.displayPath(sample.target)} />
                <span className="nfc-paper-map-size">{sample.kind === 'Directory' ? '—' : formatBytes(sample.bytes)}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>}
      {samples.length === 0 && mappingAction}
      {hasFacts ? (
        <details className="nfc-organizer-unit-facts">
          <summary>{compactStructure ? '目录结构与整理信息' : '更多整理信息'}</summary>
          {compactStructure && <OrganizerStructure unit={row} previewId={previewId} />}
          <CodePath value={row.unit} />
          <div className="nfc-unit-facts">
            <span>移动 {row.needed_moves.toLocaleString()} · 改名 {row.renamed_count.toLocaleString()}</span>
            {row.wrapper_cleanup_count !== undefined && <span>清空旧分类 {row.wrapper_cleanup_count}</span>}
          </div>
          {!row.mapping_cursor && row.total_proposals > (row.sample_moves?.length ?? 0) &&
            <p className="nfc-organizer-structure-note">目录结构根据预览示例和目标分类展示。</p>}
          {row.groups.length > 0 && <>
            <h4>全部目标分类（{row.groups.length.toLocaleString()}）</h4>
            <OrganizerDestinations groups={row.groups} />
          </>}
        </details>
      ) : <div className="nfc-organizer-unit-path"><CodePath value={row.unit} /></div>}
      <PreviewUnitDetails previewId={previewId} row={row} onDetails={onDetails} groupsShown={hasFacts} />
      </>}
    </section>
  );
}

/** Display a preview's aggregated totals and the current page of independent units. */
export function MediaOrganizerPreviewReport({ preview, selected, onSelect, onDetails, action, children, footer,
  detail, onDismissDetails, onRescan, confirmationOpen = false, pending = false, detailBusy = false, scanHandoff = false,
  fillWorkspace = false, inspectConflict = false }: {
  inspectConflict?: boolean;
  preview: MediaBatchPreview;
  selected?: MediaBatchPreviewUnit;
  onSelect: (row: MediaBatchPreviewUnit) => void;
  onDetails: OpenUnitDetails;
  action: React.ReactNode;
  children: React.ReactNode;
  footer: React.ReactNode;
  detail?: React.ReactNode;
  onDismissDetails?: () => void;
  onRescan?: () => void;
  confirmationOpen?: boolean;
  pending?: boolean;
  detailBusy?: boolean;
  scanHandoff?: boolean;
  fillWorkspace?: boolean;
}) {
  const { showThumbnails } = useDisplayPreferences();
  const { isMobile } = useResponsive();
  const [view, setView] = useState<'grid' | 'list'>('list');
  const [selectionKey, setSelectionKey] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(scanHandoff);
  const selectedCard = useRef<HTMLButtonElement>(null);
  const selectedKey = selected ? preview.job_id + '/' + selected.unit : null;
  const listView = !showThumbnails || view === 'list';
  const sheetOpen = isMobile && selectedKey !== null && selectedKey === selectionKey && !collapsed && !confirmationOpen;
  const desktopOpen = !isMobile && selected !== undefined && !collapsed;
  const [reviewFromSheet, setReviewFromSheet] = useState(false);
  const followedConflict = useRef(false);
  useEffect(() => {
    if (!inspectConflict) { followedConflict.current = false; return; }
    if (followedConflict.current || pending || !selectedKey || selected?.status !== 'blocked') return;
    followedConflict.current = true;
    setCollapsed(false);
    if (isMobile) setSelectionKey(selectedKey);
  }, [inspectConflict, selectedKey, selected?.status, isMobile, pending]);

  // Do not nest two open Radix focus scopes. Restore this sheet only when
  // cancelling the review and the same unit is still selected.
  useEffect(() => {
    if (!reviewFromSheet || confirmationOpen) return;
    setReviewFromSheet(false);
    if (!selectedKey || selectedKey !== selectionKey || !action) return;
    selectedCard.current?.focus({ preventScroll: true });
    setCollapsed(false);
  }, [action, confirmationOpen, reviewFromSheet, selectedKey, selectionKey]);

  /** Close only the current inspector and clear details tied to its row. */
  function closeInspection() {
    if (detailBusy) return;
    setCollapsed(true);
    onDismissDetails?.();
    if (!isMobile) selectedCard.current?.focus({ preventScroll: true });
  }

  /** Mobile opens a sheet only on explicit selection, including when reopening the same row. */
  function selectUnit(row: MediaBatchPreviewUnit, opener?: HTMLButtonElement) {
    if (detailBusy) return;
    setCollapsed(false);
    if (isMobile) {
      // Safari does not focus a button after touch or mouse activation.
      opener?.focus({ preventScroll: true });
      setSelectionKey(preview.job_id + '/' + row.unit);
    }
    onSelect(row);
  }

  const summary = preview.summary;
  if (!summary) return null;
  const inspector = selected && <>
    <UnitInspection key={selectedKey} row={selected} previewId={preview.job_id} onDetails={onDetails}
      onClose={isMobile ? undefined : closeInspection} closeDisabled={detailBusy} />
    {detail}
  </>;
  const organized = selected?.status === 'already_organized';
  const sheetAction = organized ? <Link className="nfc-console-button nfc-console-button-primary nfc-console-button-md"
    to={'/dashboard?' + new URLSearchParams({ directory: selected.unit })}>
    <ConsoleIcon name="folder-open" size={16} /> 打开目录
  </Link> : selected?.status === 'blocked' && onRescan ? <ConsoleButton variant="primary" onClick={onRescan}
    leadingIcon={<ConsoleIcon name="refresh" size={16} />}>重新扫描</ConsoleButton>
    : selected?.status === 'ready' && React.isValidElement<React.ComponentProps<typeof ConsoleButton>>(action)
      ? React.cloneElement(action, { onClick: event => {
        setReviewFromSheet(true);
        setCollapsed(true);
        action.props.onClick?.(event);
      } }) : null;

  return (
    <section className="nfc-organizer-workspace-report nfc-v2-batch-organizer-report" data-scan-handoff={scanHandoff || undefined}
      data-fill-workspace={fillWorkspace || undefined}
      aria-label="整理预览工作台">
      <div className={'nfc-organizer-workspace-body' + (desktopOpen ? ' has-inspector' : '')}>
        <div className="nfc-organizer-workspace-list">
          <header className="nfc-organizer-preview-header">
            <div className="nfc-organizer-preview-heading">
              <h2>整理预览</h2>
              <small className="nfc-organizer-handoff-total">共 {summary.unit_count.toLocaleString()} 个单元</small>
              <details className="nfc-organizer-preview-options">
                <summary aria-label="预览显示与统计" title="预览显示与统计">
                  <ConsoleIcon name="sliders" size={15} />
                </summary>
                <div className="nfc-organizer-preview-options-panel">
                  <div className="nfc-organizer-workspace-view-actions">
                    <div className="nfc-file-workspace-view" role="group" aria-label="整理预览显示方式">
                      <button type="button" aria-label="网格视图" aria-pressed={!listView} disabled={!showThumbnails}
                        onClick={() => setView('grid')}><ConsoleIcon name="layout-dashboard" size={15} /></button>
                      <button type="button" aria-label="列表视图" aria-pressed={listView}
                        onClick={() => setView('list')}><ConsoleIcon name="list-checks" size={15} /></button>
                    </div>
                    <ThumbnailSwitch />
                  </div>
                  <div className="nfc-unit-facts" aria-label="变更统计">
                    <span>{summary.unit_count.toLocaleString()} 个整理单元 · {summary.file_count.toLocaleString()} 个文件</span>
                    {summary.total_bytes !== undefined && <span>{formatBytes(summary.total_bytes)}</span>}
                    <span>待整理 {summary.ready_count - (summary.recycle_count ?? 0)}</span>
                    <span>冲突 {summary.blocked_count}</span>
                    {!!summary.recycle_count && <span>待回收 {summary.recycle_count}</span>}
                    <span>已整理 {summary.already_organized_count}</span>
                    <span>跳过 {summary.skipped_count}</span>
                    {!!summary.needs_assignment_count && <span>待归属作者 {summary.needs_assignment_count}</span>}
                    {summary.totals && <span>图片 {summary.totals.P} · 视频 {summary.totals.V} · 其他 {summary.totals.Other}</span>}
                    <span>预计移动 {summary.needed_moves.toLocaleString()}</span>
                    <span>预计改名 {summary.renamed_count.toLocaleString()}</span>
                    {summary.wrapper_cleanup_count !== undefined && <span>预计清空旧分类 {summary.wrapper_cleanup_count}</span>}
                  </div>
                </div>
              </details>
            </div>
            {children}
          </header>
          {pending ? <p className="nfc-file-workspace-loading" role="status">正在读取此页预览…</p> : preview.units.length > 0 ? (
          <ul className={'nfc-unit-gallery' + (listView ? ' is-compact' : '')} role="list" aria-label="逐目录整理预览">
            {preview.units.map(row => {
              const sample = row.sample_moves?.find(move => move.kind === 'P') ??
                row.sample_moves?.find(move => move.kind === 'V');
              return (
                <li key={preview.job_id + '/' + row.unit}>
                  <button type="button" className="nfc-unit-card" data-unit-status={row.status} aria-pressed={selected?.unit === row.unit && (!scanHandoff || !collapsed)}
                    disabled={detailBusy}
                    ref={selected?.unit === row.unit ? selectedCard : undefined}
                    title={row.unit} aria-haspopup={isMobile ? 'dialog' : undefined}
                    aria-controls={selected?.unit === row.unit && (desktopOpen || sheetOpen) ? 'organizer-unit-inspection' : undefined}
                    onClick={event => selectUnit(row, event?.currentTarget)}>
                    <MediaThumbnail path={row.unit} kind={row.recycle_reason ? 'file' : 'directory'}
                      size={listView ? 'small' : 'cover'} representativeFile={sample?.source} />
                    <span className="nfc-unit-caption">
                      <strong>{unitName(row.unit)}</strong>
                      <small>{row.status === 'blocked'
                        ? conflictLabels[row.conflicts[0]?.reason] ?? row.reason ?? '需要核对目标路径'
                        : scanHandoff ? unitLayoutLabel(row) : unitMediaLabel(row)}</small>
                      <StatusBadge status={previewTones[row.status]} label={row.recycle_reason ? '待回收' : previewLabels[row.status]} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          ) : <ConsoleEmpty title="当前筛选没有整理单元" />}
          {footer && <div className="nfc-organizer-preview-pagination">{footer}</div>}
        </div>
        {desktopOpen && <aside key={selectedKey} className="nfc-organizer-workspace-inspector" aria-label="整理详情">{inspector}</aside>}
      </div>
      {isMobile && selectionKey !== null && <ConsoleSheet open={sheetOpen} onClose={closeInspection} title="整理详情"
        className="nfc-organizer-workspace-sheet" mobileDetents dismissDisabled={detailBusy} returnFocusFallback={() => confirmationOpen ? null : selectedCard.current}
        footer={<div className="nfc-organizer-sheet-actions">
          <ConsoleButton onClick={closeInspection} disabled={detailBusy}>{organized ? '关闭' : '返回列表'}</ConsoleButton>
          {sheetAction}
        </div>}>
        {inspector}
      </ConsoleSheet>}
      {action && <footer className="nfc-unit-confirmation">
        <span><strong>{summary.recycle_count === summary.ready_count
          ? `${summary.recycle_count.toLocaleString()} 个附带文件移入极空间回收站`
          : `${(summary.ready_count - (summary.recycle_count ?? 0)).toLocaleString()} 个目录可整理`}</strong>
          {!!summary.recycle_count && summary.recycle_count !== summary.ready_count &&
            ` · ${summary.recycle_count.toLocaleString()} 个附带文件移入极空间回收站`}
          {summary.blocked_count > 0 && ` · ${summary.blocked_count} 处冲突`}
          {summary.already_organized_count > 0 && ` · ${summary.already_organized_count} 项已整理`}</span>
        {action}
      </footer>}
    </section>
  );
}

/** Read the selected unit's mapping independently of the preview table page. */
export function MediaOrganizerMappingReport({ previewId, mappingId, unit, onClose, embedded = false }: {
  previewId: OrganizerJobId;
  mappingId: string;
  unit: string;
  onClose: () => void;
  embedded?: boolean;
}) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const reportRef = useRef<HTMLDivElement>(null);
  const { data, error, isError } = useQuery({
    queryKey: ['mediaOrganizerMapping', previewId, mappingId, page, pageSize],
    queryFn: () => mediaOrganizerBatchApi.getMapping(previewId, mappingId, page, pageSize),
  });
  const paths = usePathPrefix(commonDirectoryPrefix(data?.moves.flatMap(move => [move.source, move.target]) ?? []));
  const records = data && <ul className="nfc-v2-batch-organizer-records" role="list" aria-label="媒体文件位置调整明细">
    {data.moves.map(move => (
      <li key={move.source}>
        <div className="nfc-v2-batch-organizer-record-heading">
          <strong className="nfc-v2-batch-organizer-kind">{mappingKindLabels[move.kind]}</strong>
          {move.kind !== 'Directory' && <span>{formatBytes(move.bytes)}</span>}
        </div>
        <dl className="nfc-v2-batch-organizer-paths">
          <div><dt>源路径</dt><dd><CodePath value={move.source} displayValue={paths.displayPath(move.source)} /></dd></div>
          <div><dt>目标路径</dt><dd><CodePath value={move.target} displayValue={paths.displayPath(move.target)} /></dd></div>
        </dl>
      </li>
    ))}
  </ul>;

  useEffect(() => {
    reportRef.current?.focus({ preventScroll: true });
    reportRef.current?.scrollIntoView?.({ block: embedded ? 'nearest' : 'start', behavior: 'instant' });
  }, [embedded]);

  return (
    <div className="nfc-v2-batch-organizer-focus-region" ref={reportRef} tabIndex={-1}
      role="region" aria-label="完整源 → 目标映射">
      <DataPanel title="完整源 → 目标映射" variant="dense" className={panelClass}
        description={<CodePath value={unit} />}
        action={<ConsoleButton size="sm" variant="ghost" onClick={onClose}>关闭</ConsoleButton>}>
        {isError ? (
          <p className="nfc-v2-batch-error" role="alert">{getStructuredApiError(error).message || '无法读取完整映射'}</p>
        ) : data ? (
          <>
            <PathPrefixDisclosure {...paths} />
            <ResponsiveDataView
              desktop={embedded ? records : <div className="nfc-v2-batch-media-scroll">
                <table className="nfc-v2-batch-media-table">
                  <caption className="nfc-v2-batch-media-sr-only">媒体文件位置调整明细</caption>
                  <thead><tr><th scope="col">类型</th><th scope="col">源路径</th>
                    <th scope="col">目标路径</th><th scope="col">大小</th></tr></thead>
                  <tbody>{data.moves.map(move => (
                    <tr key={move.source}>
                      <td>{move.kind === 'Directory' ? mappingKindLabels.Directory : move.kind}</td>
                      <td><CodePath value={move.source} displayValue={paths.displayPath(move.source)} /></td>
                      <td><CodePath value={move.target} displayValue={paths.displayPath(move.target)} /></td>
                      <td>{move.kind === 'Directory' ? '—' : formatBytes(move.bytes)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>}
              mobile={records}
            />
            <ConsolePagination page={page} pageSize={pageSize} total={data.total_moves}
              pageSizes={[25, 50, 100]} onChange={(next, size) => { setPage(next); setPageSize(size); }} />
          </>
        ) : <p role="status">正在读取映射…</p>}
      </DataPanel>
    </div>
  );
}

/** Show a file verified by the conflict report and copy its full path on demand. */
function ConflictEntry({ role, entry, unit, onCompare }: {
  role: ConflictImageSide; entry: MediaConflictEntry | null; unit: string;
  onCompare?: (side: ConflictImageSide, opener: HTMLButtonElement) => void;
}) {
  const displayPath = entry?.path.startsWith(unit + '/') ? '…/' + entry.path.slice(unit.length + 1) : undefined;
  const kind = entry?.type === 'directory' ? 'directory' : entry && (mediaThumbnailKind(entry.path) ?? 'file');
  const source = role === 'source';
  const thumbnail = entry && kind && <MediaThumbnail size="cover" path={entry.path} kind={kind} />;
  return <section className="nfc-organizer-conflict-file">
    <header><h4>{source ? '拟移动的文件' : '目标已有的文件'}</h4>
      {entry && <StatusBadge status={source ? 'ready' : 'partial'} label={source ? '本次计划' : '占用目标'} />}
    </header>
    {entry && kind ? <>
      {onCompare ? <button type="button" className="nfc-organizer-conflict-file-preview nfc-conflict-compare-launcher"
        aria-label={`放大对照 ${entry.name}`} aria-haspopup="dialog" data-conflict-image-side={role}
        onClick={event => onCompare(role, event.currentTarget)}>
        {thumbnail}<ConsoleIcon name="search" size={15} />
      </button> : <div className="nfc-organizer-conflict-file-preview">{thumbnail}</div>}
      <strong>{entry.name.lastIndexOf('.') > 0 ? <><mark>{entry.name.slice(0, entry.name.lastIndexOf('.'))}</mark>{entry.name.slice(entry.name.lastIndexOf('.'))}</> : entry.name}</strong>
      <CodePath value={entry.path} displayValue={displayPath} />
      <small>{entry.type === 'directory' ? '目录' : entry.bytes === undefined ? '文件' : formatBytes(entry.bytes)}</small>
    </> : <p>暂无可核对的文件</p>}
  </section>;
}

/** Map the latest local scan to row feedback without rewriting the original outcome. */
function recheckPresentation(result?: MediaBatchConflictRecheck) {
  if (result?.status === 'ready') return { tone: 'ready', label: '复查通过', note: '可重新预览整理' };
  if (result?.status === 'already_organized') return { tone: 'completed', label: '已整理', note: '当前单元无需整理' };
  if (result) return { tone: previewTones[result.status], label: previewLabels[result.status], note: result.reason ?? '请核对当前单元' };
}

/** Show only the recorded plan and files the server could verify in the reviewed directory. */
function ResultConflictDetails({ row, detail, loading, checked, error, contentRef, onCompare }: {
  row: MediaBatchResultItem;
  detail?: MediaBatchConflict;
  loading: boolean;
  checked?: MediaBatchConflictRecheck;
  error?: string;
  contentRef: React.Ref<HTMLDivElement>;
  onCompare?: (side: ConflictImageSide, opener: HTMLButtonElement) => void;
}) {
  const target = detail?.target_path ?? row.target_path;
  const displayPath = target?.startsWith(row.unit + '/') ? '…/' + target.slice(row.unit.length + 1) : undefined;
  const state = recheckPresentation(checked);
  const verifiedPair = Boolean(detail?.source && detail?.target);
  const reviewed = state?.tone === 'ready' || state?.tone === 'completed';
  return <div className="nfc-organizer-result-detail-content" ref={contentRef}>
    <div className="nfc-organizer-result-detail-heading">
      <h3 title={row.unit} tabIndex={-1}>{unitName(row.unit)}</h3>
      <StatusBadge status={state?.tone ?? 'partial'} label={state?.label ?? '待处理'} />
    </div>
    <div className="nfc-organizer-result-conflict-note" data-reviewed={reviewed || undefined}>
      <ConsoleIcon name={reviewed ? 'check-circle' : 'info'} size={17} />
      <div><strong>{state?.note || row.reason || '此整理单元发生冲突'}</strong>
        {state ? <p>复查范围为当前整理单元。</p>
          : verifiedPair && <p>下方为本次计划中的源文件和目标占用项。</p>}</div>
    </div>
    {loading && <p className="nfc-form-note" role="status">正在读取冲突文件…</p>}
    {error && <p className="nfc-v2-batch-error" role="alert">{error}</p>}
    {detail && (detail.source || detail.target) && <div className="nfc-organizer-conflict-pair">
      <ConflictEntry role="source" entry={detail.source} unit={row.unit} onCompare={onCompare} />
      <ConflictEntry role="target" entry={detail.target} unit={row.unit} onCompare={onCompare} />
    </div>}
    <div className="nfc-organizer-result-detail-path">
      <h4><ConsoleIcon name="folder" size={15} />{target ? '本次拟移入' : '整理单元路径'}</h4>
      <CodePath key={target ?? row.unit} value={target ?? row.unit} displayValue={displayPath} />
    </div>
  </div>;
}

/** Compare only after the current report resolves both sides to previewable files. */
function comparisonPair(detail?: MediaBatchConflict): ConflictComparisonPair | undefined {
  const source = detail?.source;
  const target = detail?.target;
  if (source?.type === 'file' && target?.type === 'file' &&
      mediaThumbnailKind(source.path) === 'image' && mediaThumbnailKind(target.path) === 'image') return { source, target };
}

/** Keep the report layout mounted while a new result page replaces its rows. */
export function MediaOrganizerResultReport({ report, children, resultFilter, onResultFilter, onRescan, pending,
  page = report.page, pageSize = report.page_size,
  loadError, onRetry, dateDirectory, onSelectDate }: {
  report: MediaBatchResult;
  children: React.ReactNode;
  resultFilter: MediaBatchResultFilter;
  page?: number;
  pageSize?: number;
  onResultFilter: (filter: MediaBatchResultFilter, page?: number) => void;
  onRescan?: () => void;
  pending: boolean;
  loadError?: string;
  onRetry?: () => void;
  dateDirectory?: string;
  onSelectDate?: (directory?: string) => void;
}) {
  const { isMobile } = useResponsive();
  const { showThumbnails } = useDisplayPreferences();
  const conflictsOnly = resultFilter === 'conflict';
  const [selection, setSelection] = useState<{ job: string; unit: string } | null>(() => {
    const first = !isMobile && conflictsOnly && report.items.find(row => row.status === 'conflict');
    return first ? { job: report.job_id, unit: first.unit } : null;
  });
  const [pulse, setPulse] = useState(false);
  const [jump, setJump] = useState<{ job: string; unit?: string } | null>(null);
  const [reviews, setReviews] = useState<{ job: string; units: Record<string, MediaBatchConflictRecheck> }>();
  const [comparison, setComparison] = useState<{
    job: OrganizerJobId; side: ConflictImageSide; opener: HTMLButtonElement; returnTo?: ComparisonReturn;
  }>();
  const queryClient = useQueryClient();
  const resultList = useRef<HTMLDivElement>(null);
  const scrollArea = useRef<HTMLDivElement>(null);
  const locator = useRef<HTMLButtonElement>(null);
  const closeAnchor = useRef<HTMLButtonElement | null>(null);
  const conflictContent = useRef<HTMLDivElement>(null);
  const pulseTimer = useRef<number | null>(null);
  const revealFailures = useRef(false);
  const conflictRows = report.items.filter(row => row.status === 'conflict');
  const visibleConflict = conflictRows[0];
  const activeUnit = (!pending && jump?.job === report.job_id ? jump.unit : undefined) ??
    (selection?.job === report.job_id ? selection.unit : undefined);
  const selected = !loadError ? conflictRows.find(row => row.unit === activeUnit) : undefined;
  const cleanupMessage = {
    pending: '报告明细已排队回收，整理结果会保留。',
    released: '报告文件已回收，整理结果已保留。',
    missing: '报告文件已不存在，整理结果已保留。',
  };
  const canLocate = report.summary.conflict_count > 0 && !['released', 'missing'].includes(report.report_cleanup_status ?? '');
  const completedWithConflicts = report.status === 'completed' && canLocate && !report.report_cleanup_status;
  const activeComparison = showThumbnails && completedWithConflicts && comparison?.job === report.job_id ? comparison : undefined;
  const compareOpen = Boolean(activeComparison);
  const completedWithFailures = report.status === 'completed' && report.summary.failed_count > 0;
  const hasDates = report.status === 'completed' && Boolean(report.organized_months?.length && onSelectDate);
  const dates = hasDates && report.organized_months && onSelectDate
    ? <OrganizerResultDates key={report.job_id} months={report.organized_months} dateDirectory={dateDirectory}
      onSelectDate={onSelectDate} /> : null;
  const reviewUnits = reviews?.job === report.job_id ? reviews.units : undefined;
  const checked = selected && reviewUnits?.[selected.unit];
  const conflictKey = (job: string, unit?: string) => ['mediaOrganizerConflict', job, unit] as const;
  const detailQuery = useQuery({
    queryKey: conflictKey(report.job_id, selected?.unit),
    queryFn: () => mediaOrganizerBatchApi.getConflict(report.job_id, selected!.unit),
    enabled: !!selected && !pending && completedWithConflicts,
    retry: false,
  });
  const recheck = useMutation({
    mutationFn: ({ job, unit }: { job: string; unit: string }) => mediaOrganizerBatchApi.recheckConflict(job, unit),
    onSuccess: (result, { job, unit }) => {
      queryClient.setQueryData(conflictKey(job, unit), result);
      setReviews(previous => ({ job, units: { ...(previous?.job === job ? previous.units : {}), [unit]: result } }));
    },
  });
  const detail = detailQuery.data?.unit === selected?.unit ? detailQuery.data : undefined;
  const pair = showThumbnails ? comparisonPair(detail) : undefined;
  const activeReview = recheck.variables?.job === report.job_id && recheck.variables?.unit === selected?.unit;
  const detailError = activeReview && recheck.isError ? getStructuredApiError(recheck.error).message
    : detailQuery.isError ? getStructuredApiError(detailQuery.error).message : undefined;
  const position = selected ? conflictRows.indexOf(selected) : -1;
  const previousUnit = detail ? detail.previous_unit : conflictRows[position - 1]?.unit;
  const nextUnit = detail ? detail.next_unit : position >= 0 ? conflictRows[position + 1]?.unit : undefined;

  useEffect(() => {
    if (comparison && !activeComparison) setComparison(undefined);
  }, [activeComparison, comparison]);

  useEffect(() => () => {
    if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
  }, []);

  /** Reveal the heading and first failure together without changing the filter's keyboard focus. */
  useEffect(() => {
    if (pending || !revealFailures.current || resultFilter !== 'failed') return;
    if (loadError) return;
    revealFailures.current = false;
    const list = resultList.current;
    const area = scrollArea.current;
    if (!list || !area) return;
    area.scrollTop = 0;
    const first = area.querySelector('[data-result-row]');
    if (first && (list.getBoundingClientRect().top < 66 || first.getBoundingClientRect().bottom > window.innerHeight - 88)) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      list.scrollIntoView({ block: isMobile ? 'start' : 'nearest', behavior: reduced ? 'instant' : 'smooth' });
    }
  }, [isMobile, loadError, pending, resultFilter]);

  /** Once the requested page arrives, select the conflict, focus it and scroll its own list. */
  useEffect(() => {
    if (pending || loadError || !jump) return;
    setJump(null);
    if (jump.job !== report.job_id) return;
    const unit = jump.unit ?? (conflictsOnly ? visibleConflict?.unit : undefined);
    if (!unit) return;
    setSelection({ job: report.job_id, unit });
    const area = scrollArea.current;
    if (area) {
      const trigger = [...area.querySelectorAll<HTMLButtonElement>('button[data-result-unit]')]
        .find(button => button.dataset.resultUnit === unit);
      if (trigger) {
        closeAnchor.current = trigger;
        if (!compareOpen) trigger.focus({ preventScroll: true });
        const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
        const row = trigger.closest('tr, li')?.getBoundingClientRect() ?? trigger.getBoundingClientRect();
        const box = area.getBoundingClientRect();
        if (row.top < box.top || row.bottom > box.bottom) {
          area.scrollTo({ top: Math.max(0, area.scrollTop + row.top - box.top - (area.clientHeight - row.height) / 2), behavior });
        }
        if (box.top < 0 || box.bottom > window.innerHeight) area.scrollIntoView({ block: 'nearest', behavior });
      }
    }
    if (pulseTimer.current !== null) window.clearTimeout(pulseTimer.current);
    setPulse(true);
    pulseTimer.current = window.setTimeout(() => setPulse(false), 780);
  }, [compareOpen, conflictsOnly, jump, loadError, pending, report.job_id, visibleConflict]);

  /** Apply a batch-wide status filter and leave a date-specific view. */
  function selectResultFilter(filter: MediaBatchResultFilter) {
    if (pending || (resultFilter === filter && !dateDirectory)) return;
    revealFailures.current = filter === 'failed';
    setJump(filter === 'conflict' && completedWithConflicts && !isMobile ? { job: report.job_id } : null);
    setComparison(undefined);
    setSelection(null);
    setPulse(false);
    onResultFilter(filter);
  }

  /** Start each filtered page at its table header, including when cached rows arrive immediately. */
  useEffect(() => {
    if (scrollArea.current) scrollArea.current.scrollTop = 0;
  }, [dateDirectory, report.job_id, report.page, resultFilter]);

  /** Remember the row as the return target for the mobile disclosure. */
  function reveal(row: MediaBatchResultItem, opener: HTMLButtonElement) {
    opener.focus({ preventScroll: true });
    closeAnchor.current = opener;
    setPulse(false);
    setSelection({ job: report.job_id, unit: row.unit });
  }

  /** Close the details without altering the current result page or filters. */
  function closeDetail() {
    setSelection(null);
    setComparison(undefined);
    setPulse(false);
    if (!isMobile) (closeAnchor.current?.isConnected ? closeAnchor.current : locator.current)?.focus({ preventScroll: true });
  }

  /** Keep the selection anchored when its neighbor lives on another result page. */
  function navigateConflict(unit: string, delta: ConflictDirection, knownPage?: number) {
    if (pending) return;
    // Save the verified source before changing pages, so a failed detail can still go back.
    if (activeComparison && detail) {
      const page = Math.floor((detail.position - 1) / report.page_size) + 1;
      setComparison({ ...activeComparison, returnTo: { atUnit: unit, unit: detail.unit, direction: delta === 1 ? -1 : 1, page } });
    }
    setJump({ job: report.job_id, unit });
    if (conflictRows.some(row => row.unit === unit)) return;
    const destination = knownPage ?? (detail && Math.floor((detail.position + delta - 1) / report.page_size) + 1);
    if (destination !== undefined) onResultFilter('conflict', destination);
  }

  /** Keep the overlay session independent of a specific result row or page. */
  function launchComparison(side: ConflictImageSide, opener: HTMLButtonElement) {
    if (!pair) return;
    opener.focus({ preventScroll: true });
    setComparison({ job: report.job_id, side, opener });
  }

  /** Restore focus to the active conflict after flipping, even if its original trigger was replaced. */
  function comparisonReturnFocus() {
    const target = activeComparison && conflictContent.current?.querySelector<HTMLButtonElement>(
      `[data-conflict-image-side="${activeComparison.side}"]`);
    if (target) return target;
    return conflictContent.current?.querySelector<HTMLElement>('h3') ??
      (activeComparison?.opener.isConnected ? activeComparison.opener : null) ??
      (closeAnchor.current?.isConnected ? closeAnchor.current : locator.current);
  }

  /** Use the same recognizable directory title and status on the table and mobile list. */
  function resultName(row: MediaBatchResultItem) {
    const label = hasDates || row.status === 'failed' ? row.unit : unitName(row.unit);
    return row.status === 'conflict' ? <button type="button" className="nfc-organizer-result-trigger" title={row.unit}
      aria-expanded={selected?.unit === row.unit} aria-haspopup={isMobile ? 'dialog' : undefined}
      data-result-unit={row.unit} onClick={event => reveal(row, event.currentTarget)}>
      <ConsoleIcon name="folder" size={15} /> <span>{label}</span>
    </button> : <div className="nfc-organizer-result-name"><ConsoleIcon name="folder" size={15} />
      <strong title={row.unit}>{label}</strong>
    </div>;
  }

  /** Display the live recheck badge while keeping the batch outcome available in its totals. */
  function resultBadge(row: MediaBatchResultItem, state = recheckPresentation(reviewUnits?.[row.unit])) {
    const label = row.status === 'conflict' && conflictsOnly ? '待处理'
      : row.status === 'success' && hasDates ? '已整理' : outcomes[row.status].label;
    return <StatusBadge status={state?.tone ?? outcomes[row.status].tone} label={state?.label ?? label} />;
  }

  const detailNavigation = selected && <div className="nfc-organizer-conflict-navigation">
    <ConsoleButton variant="ghost" size="sm" aria-label="上一处冲突" disabled={pending || !previousUnit}
      leadingIcon={<ConsoleIcon name="chevron-left" size={16} />} onClick={() => previousUnit && navigateConflict(previousUnit, -1)} />
    {detail && <span>{`${detail.position} / ${detail.total}`}</span>}
    <ConsoleButton variant="ghost" size="sm" aria-label="下一处冲突" disabled={pending || !nextUnit}
      leadingIcon={<ConsoleIcon name="chevron-right" size={16} />} onClick={() => nextUnit && navigateConflict(nextUnit, 1)} />
  </div>;
  const comparisonUnit = (jump?.job === report.job_id ? jump.unit : undefined) ?? activeUnit;
  const comparisonDetail = detail?.unit === comparisonUnit ? detail : undefined;
  const comparisonLoading = pending || !loadError && (Boolean(jump) || detailQuery.isFetching && !comparisonDetail);
  const comparisonError = comparisonLoading ? undefined
    : loadError ?? (detailQuery.isError ? getStructuredApiError(detailQuery.error).message : undefined);
  const canNavigateComparison = !comparisonLoading && !loadError && Boolean(comparisonDetail || detailQuery.isError);

  /** Use the verified reverse path while the current conflict cannot provide its neighbors. */
  function comparisonStep(direction: ConflictDirection) {
    if (!canNavigateComparison) return undefined;
    const origin = activeComparison?.returnTo;
    if (!comparisonDetail && origin && origin.atUnit === comparisonUnit && origin.direction === direction) {
      return () => navigateConflict(origin.unit, direction, origin.page);
    }
    const neighbor = direction === -1 ? previousUnit : nextUnit;
    return neighbor ? () => navigateConflict(neighbor, direction) : undefined;
  }

  const comparisonDialog = activeComparison && comparisonUnit && <OrganizerConflictCompare job={report.job_id}
    unit={comparisonUnit} pair={comparisonDetail ? pair : undefined} initialSide={activeComparison.side}
    navigation={{ position: comparisonDetail?.position, total: comparisonDetail?.total ?? report.summary.conflict_count,
      onPrevious: comparisonStep(-1), onNext: comparisonStep(1) }}
    loading={comparisonLoading} error={comparisonError}
    onRetry={loadError ? onRetry : () => { void detailQuery.refetch(); }}
    returnFocus={comparisonReturnFocus} onClose={() => setComparison(undefined)} />;
  const directoryLink = detail?.target_directory && '/dashboard?' + new URLSearchParams({ directory: detail.target_directory });
  const detailActions = selected && <div className="nfc-organizer-sheet-actions nfc-organizer-conflict-actions">
    {directoryLink ? <Link className="nfc-console-button nfc-console-button-secondary" to={directoryLink}>
      <ConsoleIcon name="folder-open" size={16} />打开目标目录
    </Link> : <ConsoleButton onClick={closeDetail}>{isMobile ? '关闭' : '返回列表'}</ConsoleButton>}
    {detail?.can_recheck ? <ConsoleButton variant="primary" disabled={pending || recheck.isPending && !activeReview}
      loading={activeReview && recheck.isPending} onClick={() => recheck.mutate({ job: report.job_id, unit: selected.unit })}
      leadingIcon={<ConsoleIcon name="refresh" size={16} />}>复查这处</ConsoleButton>
      : onRescan && !detailQuery.isFetching && <ConsoleButton variant="primary" onClick={() => { closeDetail(); onRescan(); }}
        leadingIcon={<ConsoleIcon name="refresh" size={16} />}>重新扫描</ConsoleButton>}
    {nextUnit && <ConsoleButton disabled={pending} onClick={() => navigateConflict(nextUnit, 1)}
      leadingIcon={<ConsoleIcon name="arrow-right" size={16} />}>下一处</ConsoleButton>}
  </div>;

  const totals = <div className="nfc-v2-batch-media-stats" role="group" aria-label="整理结果筛选" data-result-filters="">
    <button type="button" aria-pressed={resultFilter === 'all' && !dateDirectory} aria-disabled={pending || undefined}
      onClick={() => selectResultFilter('all')}>全部结果</button>
    {resultStatuses.map(status => (
      <button key={status} type="button" data-outcome={status} ref={status === 'conflict' ? locator : undefined}
        aria-pressed={resultFilter === status} aria-disabled={pending || undefined} onClick={() => selectResultFilter(status)}>
        {outcomes[status].label} <strong>{report.summary[`${status}_count`].toLocaleString()}</strong>
      </button>
    ))}
  </div>;
  const resultTitle = conflictsOnly ? '冲突列表' : resultFilter === 'all' ? '执行结果' : `${outcomes[resultFilter].label}记录`;
  const loadingText = resultFilter === 'all' ? '正在读取结果…' : `正在读取${outcomes[resultFilter].label}记录…`;
  const skeletonCount = resultFilter === 'all' ? report.items.length : report.summary[`${resultFilter}_count`];
  const skeletonRows = [0, 1, 2].slice(0, Math.min(3, Math.max(1, skeletonCount)));
  const displayState = pending ? 'loading' : loadError ? 'error' : report.items.length ? 'rows' : 'empty';
  const emptyTitle = dateDirectory ? '这个日期没有可查看的整理结果'
    : resultFilter !== 'all' ? `没有可查看的${outcomes[resultFilter].label}记录` : '没有可查看的整理结果';
  const notice = loadError ? <div className="nfc-organizer-result-load-error" role="alert">
    <p>{loadError}</p>{onRetry && <ConsoleButton size="sm" onClick={onRetry}>重新读取</ConsoleButton>}
  </div> : <ConsoleEmpty title={emptyTitle} />;
  const content = <>
      {report.error && <p className="nfc-v2-batch-error" role="alert">{report.error}</p>}
      {report.report_cleanup_status && <p className="nfc-form-note" role="status">
        {cleanupMessage[report.report_cleanup_status]}
      </p>}
      {report.results_archived && <p className="nfc-form-note">整理明细已归档，可继续分页查看。</p>}
      {(pending || loadError || report.items.length > 0 || dateDirectory || resultFilter !== 'all') && (
        <div className={`nfc-organizer-result-workbench${selected && !isMobile ? ' has-conflict-detail' : ''}`}
          data-pulse={pulse || undefined}>
          <div ref={resultList} className="nfc-organizer-result-list" data-result-filter={resultFilter}>
            <header className={hasDates ? 'nfc-organizer-dated-ledger-header' : undefined}>
              <h3>{resultTitle}</h3>
              <span role="status" className={dateDirectory ? 'nfc-organizer-date-filter' : undefined} title={dateDirectory}>
                {pending ? loadingText : loadError ? '读取失败'
                  : `${dateDirectory ? `${dateDirectory} · ` : ''}${report.filtered_total.toLocaleString()}${conflictsOnly ? ' 处冲突' : ' 个整理单元'}`}
              </span></header>
            <div ref={scrollArea} className="nfc-organizer-result-scroll" aria-busy={pending || undefined}>
              <ResponsiveDataView
                desktop={<div className="nfc-v2-batch-media-scroll nfc-organizer-result-table-wrap">
                  <table className="nfc-v2-batch-media-table">
                    <caption className="nfc-v2-batch-media-sr-only">各整理单元结果</caption>
                    <thead><tr><th scope="col">整理单元</th><th scope="col">状态</th><th scope="col">
                      {dates && resultFilter !== 'failed' ? '结果' : '原因'}</th></tr></thead>
                    <tbody data-result-content={displayState}>
                      {pending ? skeletonRows.map(index => <tr className="nfc-organizer-result-skeleton" key={index} aria-hidden={true}>
                        <td><span /><span /></td><td><span /></td><td><span /><span /></td>
                      </tr>) : displayState !== 'rows' ? <tr><td colSpan={3}>{notice}</td></tr> : report.items.map(row => {
                      const state = recheckPresentation(reviewUnits?.[row.unit]);
                      return <tr key={row.unit} data-result-row="" data-selected={selected?.unit === row.unit || undefined}>
                        <td>{resultName(row)}</td><td>{resultBadge(row, state)}</td>
                        <td>{state?.note || row.reason || (dates && row.status === 'success' ? '已完成整理' : '—')}</td>
                      </tr>;
                    })}</tbody>
                  </table>
                </div>}
                mobile={<ul className="nfc-v2-batch-organizer-records" role="list" aria-label="各整理单元结果" data-result-content={displayState}>
                  {pending ? skeletonRows.map(index => <li className="nfc-organizer-result-skeleton" key={index} aria-hidden={true}>
                    <span /><span /><span />
                  </li>) : displayState !== 'rows' ? <li>{notice}</li> : report.items.map(row => {
                    const state = recheckPresentation(reviewUnits?.[row.unit]);
                    return <li key={row.unit} data-result-row="" data-selected={selected?.unit === row.unit || undefined}>
                      <div>{resultBadge(row, state)}</div>{resultName(row)}
                      {(state?.note || row.reason) && <p>{state?.note || row.reason}</p>}
                    </li>;
                  })}
                </ul>}
              />
            </div>
            <footer className="nfc-organizer-result-footer">
              <div hidden={Boolean(loadError && !pending)} className="nfc-organizer-result-pagination"
                {...(pending ? { inert: '', 'aria-hidden': true } : {})}>{children}</div>
              {pending && <div className="nfc-organizer-result-footer-placeholder" aria-hidden="true">
                <span>第 {page} 页</span><span>每页 {pageSize} 条</span>
              </div>}
            </footer>
          </div>
          {!isMobile && selected && <aside className="nfc-organizer-result-detail" aria-label="冲突详情">
            <header><strong>冲突详情</strong><div className="nfc-organizer-conflict-navigation">
              {detailNavigation}
              <ConsoleButton size="sm" variant="ghost" aria-label="关闭冲突详情" onClick={closeDetail}
                leadingIcon={<ConsoleIcon name="x" size={16} />} />
            </div></header>
            <ResultConflictDetails key={selected.unit} row={selected} detail={detail} contentRef={conflictContent}
              onCompare={pair ? launchComparison : undefined} loading={detailQuery.isFetching} checked={checked} error={detailError} />
            {detailActions}
          </aside>}
        </div>
      )}
      {isMobile ? <ConsoleSheet open={Boolean(selected) || compareOpen} onClose={closeDetail} title="冲突详情" mobileDetents
        className="nfc-organizer-result-sheet" footer={detailActions}
        returnFocusFallback={() => closeAnchor.current?.isConnected ? closeAnchor.current : locator.current}>
        {selected && <>{detailNavigation}<ResultConflictDetails key={selected.unit} row={selected} detail={detail}
          contentRef={conflictContent} onCompare={pair ? launchComparison : undefined}
          loading={detailQuery.isFetching} checked={checked} error={detailError} /></>}
        {comparisonDialog}
      </ConsoleSheet> : comparisonDialog}
  </>;
  return (completedWithConflicts || completedWithFailures || hasDates) ? <section className="nfc-organizer-result-report is-reviewing" aria-label="整理结果">
    <div className="nfc-organizer-result-summary">
      <div className="nfc-organizer-result-scope"><ConsoleIcon name="folder" size={16} />
        <strong title={report.selection}>{report.selection}</strong>
        <StatusBadge status="completed" label={hasDates || completedWithFailures ? '任务已结束' : '原任务已结束'} />
      </div>
      <div className="nfc-organizer-result-summary-controls">{totals}
        {(hasDates || completedWithFailures) && report.finished_at && <time className="nfc-organizer-result-timestamp" dateTime={report.finished_at}>
          完成于 {new Date(report.finished_at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
        </time>}
      </div>
    </div>
    {dates}
    {content}
  </section> : <DataPanel title="整理结果" variant="dense" className={`${panelClass} nfc-organizer-result-report`}>
    <TaskProgress status={report.status} progress={{ ...report.progress, percent: null }} />
    {totals}
    {content}
  </DataPanel>;
}
