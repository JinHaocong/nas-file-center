import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router-dom';

import { DirectoryPicker } from '../../components/DirectoryPicker';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleConfirmDialog } from '../../components/ui/ConsoleConfirmDialog';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { DataPanel } from '../../components/ui/DataPanel';
import { PageHeader } from '../../components/ui/PageHeader';
import { StatusBadge } from '../../components/ui/StatusBadge';
import {
  MediaOrganizerMappingReport, MediaOrganizerPreviewReport, MediaOrganizerResultReport,
} from './MediaOrganizerBatchReports';
import { MediaOrganizerLooseFilesReport } from './MediaOrganizerLooseFilesReport';
import { MediaOrganizerScanProgress } from './MediaOrganizerScanProgress';
import { OrganizerRescanReport } from './OrganizerRescanReport';
import { AlbumOrganizerEditor, AlbumOrganizerMode } from './AlbumOrganizerEditor';

import { getStructuredApiError } from '../../api/errors';
import {
  mediaOrganizerBatchApi, organizerJobId, type MediaBatchPreview, type MediaBatchPreviewUnit, type MediaBatchResult, type MediaBatchResultFilter,
  type MediaPreviewFilter, type OrganizerJobId,
} from '../../api/mediaOrganizerBatch';
import type { TaskStatus } from '../../types/task';

const panelClass = 'nfc-v2-batch-media-panel';
const pageSizes = [10, 25, 50, 100];
const resultFilters: readonly MediaBatchResultFilter[] = ['all', 'success', 'skipped', 'conflict', 'failed'];
const previewFilters: readonly [MediaPreviewFilter, string][] = [
  ['all', '全部'], ['ready', '待处理'], ['blocked', '冲突'], ['already_organized', '已整理'],
  ['skipped', '跳过'], ['needs_assignment', '待确认归属'],
];

interface FilterHighlight { x: number; y: number; width: number; height: number }
const primaryFilters = new Set<MediaPreviewFilter>(['ready', 'blocked', 'already_organized']);

interface ReviewedBatch {
  previewId: OrganizerJobId;
  selection: string;
  summary: NonNullable<MediaBatchPreview['summary']>;
  receipt?: { jobId: OrganizerJobId; status: TaskStatus };
}

/** Measure the current button so the active surface follows filtering and responsive wrapping. */
function OrganizerFilters({ value, counts, onChange, disabled, hasRecycle }: {
  value: MediaPreviewFilter;
  counts: Record<MediaPreviewFilter, number | undefined>;
  onChange: (filter: MediaPreviewFilter) => void;
  disabled: boolean;
  hasRecycle: boolean;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLDetailsElement>(null);
  const [highlight, setHighlight] = useState<FilterHighlight | null>(null);
  const hasUnassigned = Boolean(counts.needs_assignment) || value === 'needs_assignment';
  const primary = primaryFilters.has(value);
  const options = previewFilters.filter(([key]) => key !== 'needs_assignment' || hasUnassigned);

  useLayoutEffect(() => {
    const button = active.current;
    const container = bar.current;
    if (!button || !container) return;
    /** Publish geometry only when it changes, including after font measurements. */
    function measure() {
      if (!button) return;
      const next = { x: button.offsetLeft, y: button.offsetTop, width: button.offsetWidth, height: button.offsetHeight };
      setHighlight(previous => previous && previous.x === next.x && previous.y === next.y &&
        previous.width === next.width && previous.height === next.height ? previous : next);
    }
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    for (const candidate of container.querySelectorAll('button')) observer.observe(candidate);
    return () => observer.disconnect();
  }, [value, counts.ready, counts.blocked, counts.already_organized, hasRecycle]);

  /** Select from the main filters or close the expanded list after choosing a secondary status. */
  function filterButton([key, label]: (typeof previewFilters)[number], isPrimary: boolean) {
    return <button key={key} ref={isPrimary && value === key ? active : undefined} type="button"
      data-preview-filter={key} aria-pressed={value === key} disabled={disabled} onClick={() => {
        if (!isPrimary && more.current?.open) {
          more.current.open = false;
          more.current.querySelector('summary')?.focus();
        }
        onChange(key);
      }}>
      {key === 'ready' && !hasRecycle ? '待整理' : label} <span>{counts[key] ?? 0}</span>
    </button>;
  }

  return <div className="nfc-organizer-filter-controls" role="group" aria-label="筛选状态"
    id="media-organizer-batch-filter">
    <div ref={bar} className="nfc-organizer-workspace-filters" data-highlight={primary && Boolean(highlight)}>
      {primary && highlight && <span aria-hidden="true" className="nfc-organizer-filter-highlight" style={{
        width: highlight.width, height: highlight.height, transform: `translate(${highlight.x}px, ${highlight.y}px)`,
      }} />}
      {options.filter(([key]) => primaryFilters.has(key)).map(option => filterButton(option, true))}
    </div>
    <details ref={more} className="nfc-organizer-more-filters">
      <summary><ConsoleIcon name="sliders" size={14} />
        {primary ? '更多筛选' : options.find(([key]) => key === value)?.[1]}
      </summary>
      <div className="nfc-organizer-workspace-filters">
        {options.filter(([key]) => !primaryFilters.has(key)).map(option => filterButton(option, false))}
      </div>
    </details>
  </div>;
}

/** Check whether the current background task can still change its result. */
function isActive(status?: TaskStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'cancel_requested' || status === 'paused';
}

/** Switch between the two organizers without mixing their saved task links. */
export function MediaOrganizerBatchEditor({ workspaceHeader, workspaceActions }: { workspaceHeader: ReactNode; workspaceActions: ReactNode }) {
  const [params, setParams] = useSearchParams();
  const { state: routeState } = useLocation();
  const album = params.get('mode') === 'album';

  /** A preview from one mode cannot become the review scope for the other. */
  function changeMode(next: boolean) {
    if (album === next) return;
    setParams(current => {
      const query = new URLSearchParams(current);
      for (const key of ['preview', 'batch', 'execution', 'compare_batch', 'previous_rescan',
        'view', 'result', 'result_date', 'preview_filter', 'album_preview', 'album_batch']) query.delete(key);
      query.set('operation', 'media-organize');
      if (next) query.set('mode', 'album');
      else query.delete('mode');
      return query;
    }, { state: routeState });
  }

  return album ? <AlbumOrganizerEditor workspaceHeader={workspaceHeader} onChangeMode={changeMode} />
    : <OrdinaryMediaOrganizer workspaceActions={workspaceActions} onChangeMode={changeMode} />;
}

/** Select an organizing scope, review its preview, then submit the entire scope once. */
function OrdinaryMediaOrganizer({ workspaceActions, onChangeMode }: {
  workspaceActions: ReactNode; onChangeMode: (album: boolean) => void;
}) {
  const [params, setParams] = useSearchParams();
  const { state: routeState } = useLocation();
  const queryClient = useQueryClient();
  const savedPreviewId = organizerJobId(params, 'preview');
  const batchId = organizerJobId(params, 'batch');
  const compareBatchId = organizerJobId(params, 'compare_batch');
  const previousRescanId = organizerJobId(params, 'previous_rescan');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [inspectedUnit, setInspectedUnit] = useState<string | null>(null);
  const [action, setAction] = useState<'preview' | 'confirm' | null>(null);
  const [confirmation, setConfirmation] = useState<ReviewedBatch | null>(null);
  const receipt = confirmation?.receipt;
  const showingAcceptedConfirmation = Boolean(receipt && confirmation?.previewId === savedPreviewId &&
    (!batchId || receipt.jobId === batchId));
  const viewingLinkedPreview = Boolean(batchId && (params.get('view') === 'preview' || showingAcceptedConfirmation));
  const [problem, setProblem] = useState('');
  const [previewPage, setPreviewPage] = useState({ page: 1, size: 25 });
  const [previewFilter, setPreviewFilter] = useState<{ job: OrganizerJobId; value: MediaPreviewFilter }>();
  const watchedScan = useRef<OrganizerJobId | null>(null);
  const [justCompleted, setJustCompleted] = useState<OrganizerJobId | null>(null);
  const [resultView, setResultView] = useState<{
    id: OrganizerJobId; page: number; size: number; filter: MediaBatchResultFilter; dateDirectory?: string;
  }>();
  const [resultSnapshot, setResultSnapshot] = useState<MediaBatchResult>();
  const linkedResultFilter = resultFilters.find(value => batchId && params.get('result') === value) ?? 'all';
  const dateDirectory = linkedResultFilter === 'all' && batchId ? params.get('result_date') || undefined : undefined;
  const resultPage: { page: number; size: number; filter: MediaBatchResultFilter; dateDirectory?: string } =
    resultView?.id === batchId && resultView.filter === linkedResultFilter && resultView.dateDirectory === dateDirectory
    ? resultView : { page: 1, size: 25, filter: linkedResultFilter, dateDirectory };
  const [assignmentBusy, setAssignmentBusy] = useState(false);
  const [assignmentDraft, setAssignmentDraft] = useState<{
    previewId: OrganizerJobId; detailId: string; planId: string;
  } | null>(null);
  const [details, setDetails] = useState<{
    previewId: OrganizerJobId; unit: string; id: string; kind: 'mapping' | 'loose';
  } | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const detailOpener = useRef<HTMLButtonElement | null>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const receiptLink = useRef<HTMLAnchorElement>(null);

  useEffect(() => () => { inFlight.current?.abort(); }, []);

  const resultQuery = useQuery({
    queryKey: ['mediaOrganizerBatch', batchId, resultPage.page, resultPage.size, resultPage.filter, dateDirectory],
    queryFn: () => mediaOrganizerBatchApi.getBatch(batchId!, resultPage.page, resultPage.size, resultPage.filter, dateDirectory),
    enabled: batchId !== null,
    placeholderData: (previous, query) => query?.queryKey[1] === batchId ? previous : undefined,
    refetchInterval: query => {
      if (isActive(query.state.data?.status)) return 1200;
      return query.state.data?.report_cleanup_status === 'pending' ? 5000 : false;
    },
  });
  const freshResult = resultQuery.isPlaceholderData ? undefined : resultQuery.data;
  useEffect(() => {
    if (freshResult) setResultSnapshot(freshResult);
  }, [freshResult]);
  const resultError = resultQuery.isError ? getStructuredApiError(resultQuery.error) : undefined;
  const unavailable = resultError && (resultError.status === 401 || resultError.status === 403 || resultError.status === 404);
  const result = unavailable ? undefined
    : resultQuery.data ?? (resultSnapshot?.job_id === batchId ? resultSnapshot : undefined);
  const reviewingConflicts = result?.status === 'completed' && result.summary.conflict_count > 0 &&
    !result.report_cleanup_status && selectedPath === null && !viewingLinkedPreview;
  const showingFinishedResult = reviewingConflicts || Boolean(result?.status === 'completed' &&
    (result.summary.failed_count > 0 || result.organized_months?.length) && selectedPath === null && !viewingLinkedPreview);
  // The batch determines whether its historical preview can still be read.
  const previewId = batchId && !showingAcceptedConfirmation && (!result || result.report_cleanup_status)
    ? null : savedPreviewId ?? result?.preview_job_id ?? null;
  const linkedConflict = !batchId && Boolean(savedPreviewId) && params.get('preview_filter') === 'blocked';
  const filter: MediaPreviewFilter = linkedConflict ? 'blocked'
    : previewFilter && previewFilter.job === previewId ? previewFilter.value : 'all';
  const previewQuery = useQuery({
    queryKey: ['mediaOrganizerPreview', previewId, previewPage.page, previewPage.size, filter],
    queryFn: () => mediaOrganizerBatchApi.getPreview(previewId!, previewPage.page, previewPage.size, filter),
    enabled: previewId !== null && !showingFinishedResult,
    placeholderData: (previous, query) => query?.queryKey[1] === previewId ? previous : undefined,
    refetchInterval: query => isActive(query.state.data?.status) ? 1200 : false,
  });
  const preview = previewQuery.data;
  const liveHandoff = Boolean(previewId && !batchId && (watchedScan.current === previewId || justCompleted === previewId));
  useLayoutEffect(() => {
    if (watchedScan.current !== previewId) watchedScan.current = null;
    if (justCompleted && justCompleted !== previewId) setJustCompleted(null);
    if (!preview || !previewId || batchId || preview.job_id !== previewId) return;
    if (isActive(preview.status)) {
      watchedScan.current = previewId;
      return;
    }
    if (watchedScan.current !== previewId) return;
    watchedScan.current = null;
    const summary = preview.summary;
    if (preview.status !== 'completed' || !summary) return;
    // Select the initial result group once, using final totals. Later filter changes belong to the reader.
    const initial = summary.ready_count ? 'ready' : summary.blocked_count ? 'blocked'
      : summary.needs_assignment_count ? 'needs_assignment' : summary.already_organized_count ? 'already_organized' : 'all';
    setJustCompleted(previewId);
    setPreviewFilter({ job: previewId, value: initial });
  }, [preview, previewId, batchId, justCompleted]);
  const refreshFailed = previewQuery.isRefetchError || previewQuery.failureCount > 0 || previewQuery.fetchStatus === 'paused';
  const refreshStatus = getStructuredApiError(previewQuery.error ?? previewQuery.failureReason).status;
  const scanReconnecting = isActive(preview?.status) && refreshFailed &&
    (refreshStatus === undefined || refreshStatus === 0 || refreshStatus === 408 ||
      refreshStatus === 429 || refreshStatus >= 500);
  const existingBatchId = preview?.batch_job_id;
  useEffect(() => {
    if (!existingBatchId || batchId) return;
    setParams(current => {
      const next = new URLSearchParams(current);
      next.set('batch', existingBatchId);
      return next;
    }, { replace: true, state: routeState });
  }, [batchId, existingBatchId, routeState, setParams]);

  const suggestedPaths = params.has('preview') || params.has('batch') || params.has('execution')
    ? [] : params.getAll('directory');
  const suggested = suggestedPaths.length === 1 ? suggestedPaths[0] : '';
  const suggestedValid = suggested.startsWith('/') && !suggested.startsWith('//') && !suggested.includes('\0') &&
    !suggested.split('/').some(part => part === '..' || part === '.');
  const selection = selectedPath ?? result?.selection ?? preview?.selection ?? (suggestedValid ? suggested : '');
  const scanning = !showingFinishedResult && ((previewId !== null && previewQuery.isPending) || isActive(preview?.status));
  const organizing = (batchId !== null && resultQuery.isPending) || isActive(result?.status);
  const busy = action !== null || scanning || organizing || assignmentBusy;
  const invalidLink = (params.has('preview') && !savedPreviewId) || (params.has('batch') && !batchId);

  /** Only one user action can be submitted until its response is applied to the URL. */
  async function runAction(
    kind: NonNullable<typeof action>, fallback: string,
    submit: (signal: AbortSignal) => Promise<void>,
  ) {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setAction(kind);
    setProblem('');
    try {
      await submit(controller.signal);
    } catch (error: unknown) {
      if (!controller.signal.aborted) setProblem(getStructuredApiError(error).message || fallback);
    } finally {
      inFlight.current = null;
      if (!controller.signal.aborted) setAction(null);
    }
  }

  /** Persist job IDs in the current URL so reloading reconnects to background work. */
  function showJobs(previewJobId: OrganizerJobId | null, batchJobId?: OrganizerJobId,
    comparison?: { batch: OrganizerJobId; previousPreview?: OrganizerJobId }) {
    setParams(current => {
      const next = new URLSearchParams(current);
      next.set('operation', 'media-organize');
      next.delete('execution');
      next.delete('preview_filter');
      next.delete('directory');
      next.delete('preview');
      next.delete('batch');
      next.delete('result');
      next.delete('result_date');
      next.delete('view');
      next.delete('compare_batch');
      next.delete('previous_rescan');
      if (previewJobId) next.set('preview', previewJobId);
      if (batchJobId) next.set('batch', batchJobId);
      if (comparison) next.set('compare_batch', comparison.batch);
      if (comparison?.previousPreview) next.set('previous_rescan', comparison.previousPreview);
      return next;
    }, { replace: true, state: routeState });
  }

  /** Keep the visible result filter shareable and reopen it on browser Back. */
  function changeResultFilter(filter: MediaBatchResultFilter, page = 1) {
    if (!batchId) return;
    setResultView({ id: batchId, page, size: resultPage.size, filter });
    setParams(current => {
      const next = new URLSearchParams(current);
      next.delete('result_date');
      if (filter !== 'all') next.set('result', filter);
      else next.delete('result');
      return next;
    }, { replace: true, state: routeState });
  }

  /** Scope the ledger to one recorded date and reset its pagination. */
  function selectResultDate(directory?: string) {
    if (!batchId) return;
    setResultView({ id: batchId, page: 1, size: resultPage.size, filter: 'all', dateDirectory: directory });
    setParams(current => {
      const next = new URLSearchParams(current);
      next.delete('result');
      if (directory) next.set('result_date', directory);
      else next.delete('result_date');
      return next;
    }, { replace: true, state: routeState });
  }

  /** Keep the selected directory and apply its new preview only after successful submission. */
  async function queuePreview(path: string, signal: AbortSignal,
    comparison?: { batch: OrganizerJobId; previousPreview?: OrganizerJobId }) {
    if (!comparison) setSelectedPath(path);
    const receipt = await mediaOrganizerBatchApi.startPreview(path);
    if (signal.aborted) return;
    setPreviewPage({ page: 1, size: 25 });
    // The queue keeps following the accepted job if the user leaves this page.
    queryClient.setQueryData(['organizerQueueWatch'], { id: receipt.job_id, kind: 'preview', submittedAt: Date.now() });
    watchedScan.current = isActive(receipt.status) ? receipt.job_id : null;
    setPreviewFilter(undefined);
    setInspectedUnit(null);
    setDetails(null);
    setResultView(undefined);
    setSelectedPath(null);
    showJobs(receipt.job_id, undefined, comparison);
  }

  /** Keep the completed batch as the comparison baseline when rescanning its own scope. */
  function rescanResult() {
    if (busy || !selection) return;
    const baseline = batchId ?? compareBatchId;
    const previousPreview = !batchId && preview?.status === 'completed' ? preview.job_id : undefined;
    void runAction('preview', '无法开始目录复扫', signal =>
      queuePreview(selection, signal, baseline ? { batch: baseline, previousPreview } : undefined));
  }

  /** A directory chosen in the picker immediately starts its recursive preview. */
  function chooseDirectory(value: string | string[]) {
    if (busy || inFlight.current) return;
    const path = Array.isArray(value) ? value[0] ?? '' : value;
    if (!path) {
      setSelectedPath('');
      setDetails(null);
      setProblem('');
      showJobs(null);
      return;
    }
    if (!path.startsWith('/')) {
      setProblem('请选择 NAS 上的绝对目录');
      return;
    }
    void runAction('preview', '无法开始目录扫描', signal => queuePreview(path, signal));
  }

  /** Confirm the entire reviewed preview and follow its existing or new batch. */
  function confirmBatch() {
    if (busy || selectedPath !== null || batchId || existingBatchId || !previewId || !preview?.execution_enabled ||
      preview.status !== 'completed' || preview.selection !== selection || !preview.summary?.ready_count ||
      confirmation?.previewId !== previewId || confirmation.receipt) return;
    void runAction('confirm', '无法开始整理', async signal => {
      const receipt = await mediaOrganizerBatchApi.startBatch(previewId);
      if (signal.aborted) return;
      queryClient.setQueryData(['organizerQueueWatch'], { id: receipt.job_id, kind: 'batch', submittedAt: Date.now() });
      setConfirmation({ ...confirmation, receipt: { jobId: receipt.job_id, status: receipt.status } });
      showJobs(previewId, receipt.job_id);
    });
  }

  const currentPreview = selectedPath === null && preview?.selection === selection ? preview : undefined;
  const comparing = Boolean(!batchId && compareBatchId && previewId && currentPreview?.status === 'completed' && params.get('view') !== 'preview');
  const currentResult = selectedPath === null && !viewingLinkedPreview ? result : undefined;
  const showScanContext = !showingFinishedResult && !comparing;
  const scanProblem = previewQuery.isError && !scanReconnecting ? getStructuredApiError(previewQuery.error).message || '无法读取预览'
    : currentPreview?.status === 'failed' ? currentPreview.error || '目录扫描失败' : undefined;
  const scanCancelled = currentPreview?.status === 'cancelled';
  const readingPreview = !currentPreview && (action === 'preview' || scanning);
  const canConfirm = currentPreview?.status === 'completed' &&
    currentPreview.execution_enabled && Boolean(currentPreview.summary?.ready_count) &&
    batchId === null && !existingBatchId;
  const currentUnit = currentPreview?.units.find(row => row.unit === inspectedUnit) ?? currentPreview?.units[0];
  const currentDetails = details?.previewId === previewId && details?.unit === currentUnit?.unit ? details : null;
  const previewSummary = currentPreview?.summary;
  const confirmationOpen = Boolean(confirmation && (receipt
    ? receipt.jobId === batchId || (!batchId && confirmation.previewId === previewId)
    : canConfirm && confirmation.previewId === previewId));
  const confirmSummary = confirmation?.summary;
  const confirmRecycleCount = confirmSummary?.recycle_count ?? 0;
  const submitting = action === 'confirm';
  const confirmPhase = receipt ? 'accepted' : submitting ? 'submitting' : problem ? 'failed' : 'review';
  const acceptedLabel = receipt?.status === 'queued' ? '已入队' : '已提交';
  const recycleCount = previewSummary?.recycle_count ?? 0;

  useEffect(() => {
    if (!confirmationOpen || submitting) return;
    if (receipt) receiptLink.current?.focus({ preventScroll: true });
    else if (problem) submitButton.current?.focus({ preventScroll: true });
  }, [confirmationOpen, problem, receipt, submitting]);

  /** Switch between the result and its linked preview without submitting another scan. */
  function showLinkedPreview(show: boolean) {
    if (show && !previewId) {
      showJobs(null);
      return;
    }
    setParams(current => {
      const next = new URLSearchParams(current);
      if (show) next.set('view', 'preview');
      else next.delete('view');
      return next;
    }, { state: routeState });
  }

  /** Show the scope of the reviewed preview before committing its changes. */
  function reviewBatch(open: boolean) {
    if (inFlight.current) return;
    setProblem('');
    setConfirmation(open && canConfirm && !busy && previewId && currentPreview && previewSummary
      ? { previewId, selection: currentPreview.selection, summary: previewSummary } : null);
  }

  /** Switch the inspector and discard any detail report belonging to the previous unit. */
  function inspectUnit(row: MediaBatchPreviewUnit) {
    if (assignmentBusy) return;
    if (currentUnit?.unit !== row.unit) setDetails(null);
    setInspectedUnit(row.unit);
  }

  /** Open the paginated report attached to one preview row. */
  function openDetails(row: MediaBatchPreviewUnit, opener: HTMLButtonElement) {
    if (!previewId || assignmentBusy) return;
    const id = row.loose_id ?? row.mapping_id;
    if (!id) return;
    detailOpener.current = opener;
    setDetails({ previewId, unit: row.unit, id, kind: row.loose_id ? 'loose' : 'mapping' });
  }

  /** Return keyboard focus to the row that opened the report. */
  function closeDetails() {
    if (assignmentBusy) return;
    setDetails(null);
    const opener = detailOpener.current;
    // 窗口尺寸跨过断点后，详情可能已经移动到目录卡片所在的行。
    if (opener?.isConnected === false) {
      document.querySelector<HTMLButtonElement>('.nfc-unit-card[aria-pressed="true"]')?.focus({ preventScroll: true });
    } else {
      opener?.focus({ preventScroll: true });
      opener?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    }
  }

  /** A different filter starts on page one and keeps detail tied to visible data. */
  function changeFilter(nextFilter: MediaPreviewFilter) {
    if (nextFilter === filter || assignmentBusy || !previewId) return;
    setDetails(null);
    setInspectedUnit(null);
    setPreviewFilter({ job: previewId, value: nextFilter });
    if (linkedConflict) setParams(current => {
      const next = new URLSearchParams(current);
      next.delete('preview_filter');
      return next;
    }, { replace: true, state: routeState });
    setPreviewPage(previous => ({ ...previous, page: 1 }));
  }

  const filterCounts = {
    all: previewSummary?.unit_count,
    ready: previewSummary?.ready_count,
    blocked: previewSummary?.blocked_count,
    already_organized: previewSummary?.already_organized_count,
    skipped: previewSummary?.skipped_count,
    needs_assignment: previewSummary?.needs_assignment_count,
  } satisfies Record<MediaPreviewFilter, number | undefined>;

  const detailReport = currentDetails?.kind === 'mapping' ? (
    <MediaOrganizerMappingReport key={`${currentDetails.previewId}:${currentDetails.id}`}
      previewId={currentDetails.previewId} mappingId={currentDetails.id} unit={currentDetails.unit}
      onClose={closeDetails} embedded />
  ) : currentDetails?.kind === 'loose' ? (
    <MediaOrganizerLooseFilesReport key={`${currentDetails.previewId}:${currentDetails.id}`}
      previewId={currentDetails.previewId} looseId={currentDetails.id} author={currentDetails.unit}
      disabled={busy} onClose={closeDetails} onDraftBusyChange={setAssignmentBusy}
      planId={assignmentDraft?.previewId === currentDetails.previewId && assignmentDraft.detailId === currentDetails.id
        ? assignmentDraft.planId : undefined}
      onDraftCreated={planId => setAssignmentDraft({
        previewId: currentDetails.previewId, detailId: currentDetails.id, planId,
      })} />
  ) : null;

  return (
    <>
      {showingFinishedResult || comparing ? <PageHeader title="整理结果" actions={<>
        <ConsoleButton variant="secondary" size="sm" leadingIcon={<ConsoleIcon name="arrow-left" size={16} />}
          onClick={() => showLinkedPreview(true)}>{comparing ? '查看复扫预览' : previewId ? '返回预览' : '返回整理'}</ConsoleButton>
        {comparing && <StatusBadge status="completed" label="复扫完成" />}
        {(comparing || !result?.report_cleanup_status) && <ConsoleButton variant="secondary" size="sm" disabled={busy}
          leadingIcon={<ConsoleIcon name="refresh" size={16} />} onClick={rescanResult}>重新扫描</ConsoleButton>}
      </>} /> : <PageHeader title="智能媒体整理" description={<span className="nfc-paper-scope-path" title={selection}>
        <ConsoleIcon name="folder-open" size={16} /><span>{selection || '选择目录以预览整理方案'}</span>
      </span>} />}
      {!showingFinishedResult && !comparing && <section className="nfc-organizer-scope" aria-label="整理目录">
        <AlbumOrganizerMode album={false} onChange={onChangeMode} disabled={busy} />
        {workspaceActions}
        <div className="nfc-organizer-scope-controls">
          <strong><ConsoleIcon name="folder-open" size={16} />整理范围</strong>
          <DirectoryPicker value={selection} onChange={chooseDirectory} disabled={busy}
            allowManualInput={false} placeholder="选择媒体所在的目录" />
          {selection && <ConsoleButton variant="secondary" disabled={busy} leadingIcon={<ConsoleIcon name={suggestedValid && !currentPreview ? 'play' : 'refresh'} size={16} />}
            onClick={() => chooseDirectory(selection)}>{suggestedValid && !currentPreview ? '预览' : '重新扫描'}</ConsoleButton>}
          {viewingLinkedPreview && !showingAcceptedConfirmation && result &&
            <ConsoleButton variant="secondary" onClick={() => showLinkedPreview(false)}>
            查看整理结果
          </ConsoleButton>}
        {!batchId && compareBatchId && currentPreview?.status === 'completed' && <ConsoleButton variant="secondary"
          onClick={() => showLinkedPreview(false)}>查看复扫变化</ConsoleButton>}
        </div>

        {invalidLink && <p className="nfc-v2-batch-error" role="alert">整理任务编号无效</p>}
        {suggestedPaths.length > 0 && !suggestedValid &&
          <p className="nfc-v2-batch-error" role="alert">目录入口无效，请重新选择目录。</p>}
        {problem && !confirmationOpen && <p className="nfc-v2-batch-error" role="alert">{problem}</p>}
      </section>}
      {!selection && !previewId && !batchId && !invalidLink && !problem && <section className="nfc-paper-organizer-empty">
        <ConsoleIcon name="folders" size={31} />
        <h2>选择要整理的目录</h2>
        <p>选择文件夹后自动扫描子目录。预览会列出路径变化和冲突，确认前不会修改文件。</p>
      </section>}
      {suggestedValid && !previewId && !batchId && !invalidLink && selection && !problem && !readingPreview && (
        <section className="nfc-paper-organizer-empty">
          <ConsoleIcon name="folder-open" size={31} />
          <h2>{selection.split('/').filter(Boolean).pop() || selection}</h2>
          <p>点击“预览”扫描此目录，核对分类、重命名和目标冲突。预览不会修改文件。</p>
        </section>
      )}
      {(showingFinishedResult || comparing) && problem && <p className="nfc-v2-batch-error" role="alert">{problem}</p>}
      {comparing && <OrganizerRescanReport key={previewId!} batchId={compareBatchId!} previewId={previewId!}
        previousPreviewId={previousRescanId ?? undefined} />}

      {showScanContext && (scanProblem || scanCancelled || readingPreview) && (
        <DataPanel title="目录扫描" variant="dense" className={panelClass}>
          <p role={scanProblem ? 'alert' : 'status'}>{scanProblem || (scanCancelled ? '目录扫描已取消' : '正在读取目录预览…')}</p>
          {previewQuery.isError && !scanReconnecting &&
            <ConsoleButton size="sm" onClick={() => void previewQuery.refetch()}>重新读取预览</ConsoleButton>}
        </DataPanel>
      )}
      {showScanContext && !scanProblem && currentPreview && (scanning ||
        (currentPreview.status === 'completed' && currentPreview.summary && !currentResult)) &&
        <MediaOrganizerScanProgress key={currentPreview.job_id} preview={currentPreview}
          reconnecting={scanReconnecting} updatedAt={previewQuery.dataUpdatedAt} />}

      {currentResult ? (
        <MediaOrganizerResultReport report={currentResult} resultFilter={resultPage.filter}
          page={resultPage.page} pageSize={resultPage.size}
          pending={resultQuery.isPlaceholderData || (resultQuery.isFetching && (!resultQuery.data || !!resultError))}
          loadError={resultError?.message} onRetry={() => void resultQuery.refetch()}
          onRescan={selection && !busy ? rescanResult : undefined}
          onResultFilter={changeResultFilter} dateDirectory={dateDirectory} onSelectDate={selectResultDate}>
          {currentResult.filtered_total > 0 && <ConsolePagination
            page={resultPage.page} pageSize={resultPage.size}
            total={!resultQuery.isPlaceholderData && !resultError ? currentResult.filtered_total : 0} pageSizes={pageSizes}
            onChange={(page, size) => {
              if (batchId) setResultView({ id: batchId, page, size, filter: resultPage.filter, dateDirectory });
            }} />}
        </MediaOrganizerResultReport>
      ) : batchId && selectedPath === null && !viewingLinkedPreview && (
        <DataPanel title="整理结果" variant="dense" className={panelClass}>
          {resultQuery.isError ? (
            <>
              <p role="alert">{getStructuredApiError(resultQuery.error).message || '无法读取整理结果'}</p>
              {resultPage.filter !== 'all' && <ConsoleButton size="sm" onClick={() => changeResultFilter('all')}>
                查看全部结果
              </ConsoleButton>}
            </>
          ) : <p role="status">正在读取整理进度…</p>}
        </DataPanel>
      )}

      {!showingFinishedResult && !comparing && currentPreview?.status === 'completed' && currentPreview.summary && (
        <MediaOrganizerPreviewReport key={'report/' + previewId} preview={currentPreview} selected={currentUnit} onSelect={inspectUnit} onDetails={openDetails}
          inspectConflict={linkedConflict && filter === 'blocked'} scanHandoff={liveHandoff} fillWorkspace={!batchId || viewingLinkedPreview}
          detail={detailReport} onDismissDetails={() => setDetails(null)} pending={previewQuery.isPlaceholderData}
          detailBusy={assignmentBusy} confirmationOpen={confirmationOpen}
          onRescan={selection && !busy ? () => chooseDirectory(selection) : undefined}
          action={canConfirm && (
            <ConsoleButton size="sm" variant="primary" disabled={busy} loading={action === 'confirm'}
              aria-label={recycleCount ? '确认整理与回收' : '确认整理全部'}
              leadingIcon={<ConsoleIcon name="arrow-right" size={15} />}
              onClick={event => {
                event?.currentTarget.focus({ preventScroll: true });
                reviewBatch(true);
              }}>{recycleCount ? '确认整理与回收' : `核对 ${currentPreview.summary.ready_count.toLocaleString()} 个目录`}</ConsoleButton>
          )}
          footer={currentPreview.filtered_total > pageSizes[0] && <ConsolePagination page={previewPage.page} pageSize={previewPage.size}
            total={currentPreview.filtered_total} pageSizes={pageSizes}
            onChange={(page, size) => {
              if (assignmentBusy) return;
              setDetails(null);
              setPreviewPage({ page, size });
            }} />}>
          {!currentPreview.execution_enabled && <p className="nfc-form-note">当前仅可预览。</p>}
          {currentPreview.summary.ready_count === 0 && <p className="nfc-form-note">没有可整理的单元。</p>}
          {!!currentPreview.summary.needs_assignment_count && (
            <p className="nfc-form-note">批量整理会跳过待确认归属的散件。可逐个作者选择文件和目标资源包。</p>
          )}
          <OrganizerFilters value={filter} counts={filterCounts} onChange={changeFilter} disabled={assignmentBusy} hasRecycle={recycleCount > 0} />
        </MediaOrganizerPreviewReport>
      )}
      <ConsoleConfirmDialog open={confirmationOpen} onOpenChange={reviewBatch}
        className={`nfc-organizer-submit nfc-organizer-submit-${confirmPhase}`}
        title={confirmRecycleCount ? '确认整理与回收' : '确认整理'}
        icon={<ConsoleIcon name="layers" size={17} />}
        description={confirmSummary && <div className="nfc-organizer-batch-confirmation">
          <div className="nfc-organizer-batch-confirmation-path">
            <strong>本次整理范围</strong>
            <span><ConsoleIcon name="folder-open" size={15} /><code>{confirmation?.selection}</code></span>
          </div>
          <dl className="nfc-organizer-batch-confirmation-counts">
            <div><dt>待整理目录</dt><dd>{(confirmSummary.ready_count - confirmRecycleCount).toLocaleString()}</dd></div>
            <div><dt>跳过</dt><dd>{(confirmSummary.already_organized_count + confirmSummary.skipped_count).toLocaleString()}</dd></div>
            <div><dt>冲突目录</dt><dd>{confirmSummary.blocked_count.toLocaleString()}</dd></div>
            {(confirmSummary.needs_assignment_count ?? 0) > 0 && <div><dt>待确认归属</dt><dd>{confirmSummary.needs_assignment_count?.toLocaleString()}</dd></div>}
            {confirmRecycleCount > 0 && <div><dt>附带文件回收</dt><dd>{confirmRecycleCount.toLocaleString()}</dd></div>}
          </dl>
          <p>执行已核对的整理方案。冲突和待确认归属的目录会跳过。</p>
          {confirmRecycleCount > 0 && <p>附带文件将移入极空间回收站。</p>}
        </div>}
        actionFeedback={<div className="nfc-organizer-submit-feedback" aria-live="polite">
          {receipt ? <><ConsoleIcon name="check-circle" size={14} />任务 #{receipt.jobId} {acceptedLabel}</>
            : submitting ? <><ConsoleIcon name="info" size={14} />正在提交已核对的整理方案</>
            : problem ? <><ConsoleIcon name="info" size={14} /><span>{problem} · 已保留本次选择</span></> : null}
        </div>}
        secondaryAction={receipt && <Link ref={receiptLink} className="nfc-console-button nfc-console-button-ghost"
          to={'/tasks?' + new URLSearchParams({ task: receipt.jobId })} state={routeState} onClick={() => reviewBatch(false)}>
          查看任务 <ConsoleIcon name="arrow-right" size={14} />
        </Link>}
        cancelText="返回核对" confirmButtonRef={submitButton}
        confirmIcon={<ConsoleIcon name={receipt ? 'check' : problem ? 'refresh' : 'arrow-right'} size={15} />}
        confirmText={receipt ? acceptedLabel : submitting ? '正在提交' : problem ? '重试提交' : '确认整理'}
        onConfirm={confirmBatch} disabled={Boolean(receipt) || !canConfirm || busy}
        busy={submitting} danger={confirmRecycleCount > 0 && !receipt} />
    </>
  );
}
