import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Logs } from 'lucide-react';

import { WorkerStatusCard } from '../../components/tasks/WorkerStatusCard';
import { TaskProgress } from '../../components/tasks/TaskProgress';
import { TaskDetailDrawer } from '../../components/tasks/TaskDetailDrawer';
import { canKeepTaskSnapshot, TaskConnectionNotice, useTaskConnection } from '../../components/tasks/TaskConnectionNotice';
import { TaskDeleteButton } from '../../components/tasks/TaskDeleteButton';
import { TaskHistoryCleanupModal } from '../../components/tasks/TaskHistoryCleanupModal';
import { OrganizerReportInventory } from '../../components/tasks/OrganizerReportInventory';
import { TaskRowCommand, TaskRowFeedback,
  getTaskRowActionFailure, getTaskRowCommand } from '../../components/tasks/TaskRowFeedback';
import { PageHeader } from '../../components/ui/PageHeader';
import { DataPanel } from '../../components/ui/DataPanel';
import { ActionBar } from '../../components/ui/ActionBar';
import { ResponsiveDataView } from '../../components/ui/ResponsiveDataView';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleSelect } from '../../components/ui/ConsoleSelect';
import { ConsoleSheet } from '../../components/ui/ConsoleSheet';
import { ConsoleIcon, type ConsoleIconName } from '../../components/ui/ConsoleIcon';
import { ProgressMotionTrack } from '../../components/ui/ProgressMotionTrack';

import type { MediaBatchPreview } from '../../api/mediaOrganizerBatch';
import { tasksApi } from '../../api/tasks';
import { useAuth } from '../../contexts/AuthContext';
import { fileWorkspaceReturn } from '../../components/layout/navItems';
import { computeProgressPercentage, getReportedTaskSpeed, taskClockLabel } from '../../components/tasks/task_utils';
import { getTaskDeleteAvailability } from '../../components/tasks/task_cleanup';
import { useTaskRowActions } from '../../components/tasks/useTaskRowActions';
import { useResponsive } from '../../hooks/useResponsive';
import { useTitle } from '../../hooks/useTitle';
import { formatDateTime } from '../../utils/format';
import { sqliteIdText } from '../../utils/sqliteId';
import { taskTypeLabel } from '../../utils/taskTypeLabel';
import { useTaskHistoryPosition } from './useTaskHistoryPosition';
import { useTaskCompletionHandoff } from './useTaskCompletionHandoff';

import type { TaskId, TaskItem } from '../../types/task';

const STATUS_OPTIONS = [
  { label: '全部状态', value: 'all' },
  { label: '排队中 (queued)', value: 'queued' },
  { label: '执行中 (running)', value: 'running' },
  { label: '已暂停 (paused)', value: 'paused' },
  { label: '取消中 (cancel_requested)', value: 'cancel_requested' },
  { label: '已取消 (cancelled)', value: 'cancelled' },
  { label: '已失败 (failed)', value: 'failed' },
  { label: '已完成 (completed)', value: 'completed' },
];

const JOB_TYPE_OPTIONS = [
  { label: '全部类型', value: 'all' },
  { label: taskTypeLabel('media-organizer-preview'), value: 'media-organizer-preview' },
  { label: taskTypeLabel('album-organizer-preview'), value: 'album-organizer-preview' },
  { label: taskTypeLabel('media-organizer-batch'), value: 'media-organizer-batch' },
  { label: taskTypeLabel('album-organizer-batch'), value: 'album-organizer-batch' },
  { label: taskTypeLabel('fclones-scan'), value: 'fclones-scan' },
  { label: taskTypeLabel('media-dedupe-scan'), value: 'media-dedupe-scan' },
  { label: taskTypeLabel('media-dedupe-execute'), value: 'media-dedupe-execute' },
  { label: taskTypeLabel('index-root'), value: 'index-root' },
  { label: taskTypeLabel('workflow-scheduled'), value: 'workflow-scheduled' },
  { label: taskTypeLabel('workflow-quick-run'), value: 'workflow-quick-run' },
  { label: taskTypeLabel('media-analysis'), value: 'media-analysis' },
  { label: taskTypeLabel('media-integrity-verify'), value: 'media-integrity-verify' },
  { label: taskTypeLabel('download-verify-webdav'), value: 'download-verify-webdav' },
  { label: taskTypeLabel('cloud-copy'), value: 'cloud-copy' },
];

const QUICK_STATUS_OPTIONS = [
  { label: '全部', value: 'all' },
  { label: '进行中', value: 'running' },
  { label: '已完成', value: 'completed' },
  { label: '异常', value: 'failed' },
] as const;
const EXTRA_STATUS_OPTIONS = STATUS_OPTIONS.filter(option => !QUICK_STATUS_OPTIONS.some(status =>
  status.value === option.value && status.value !== 'all'));

const TASK_ICONS: Record<string, ConsoleIconName> = {
  'media-dedupe-scan': 'image', 'media-dedupe-execute': 'list-checks',
  'media-analysis': 'file-search', 'media-integrity-verify': 'file-check', 'media-organizer-batch': 'layers',
  'media-organizer-preview': 'folder-open', 'fclones-scan': 'search', 'index-root': 'database',
  'album-organizer-preview': 'folder-open', 'album-organizer-batch': 'layers',
  'workflow-quick-run': 'workflow', 'workflow-scheduled': 'workflow', 'cloud-copy': 'cloud',
};

const SEARCH_DELAY_MS = 260;
const SEARCH_MAX_LENGTH = 200;
const NO_TASK_ITEMS: TaskItem[] = [];

/** Keep search highlighting literal, with the same ASCII case folding as the history API. */
function taskMatch(text: string, keyword: string): React.ReactNode {
  if (!keyword) return text;
  const literal = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/[a-z]/gi, char => `[${char.toLowerCase()}${char.toUpperCase()}]`);
  return text.split(new RegExp(`(${literal})`)).map((part, index) =>
    index % 2 ? <mark key={index}>{part}</mark> : part);
}

/** Read the historical page and page size independently of the task identifier. */
function positivePage(value: string | null, fallback: number): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

/** Restore the matching launcher if polling moved it while its detail was open. */
function taskQueueFocusTarget() {
  const queue = document.getElementById('nfc-task-queue');
  const launcher = queue?.querySelector<HTMLElement>('.nfc-record-selected [data-task-detail]:not(:disabled):not([aria-disabled="true"])');
  // A hidden launcher cannot take focus, so fall back to the queue itself.
  return launcher?.getClientRects().length ? launcher : queue;
}

/** Share status labels between the live shortcuts and the unapplied mobile draft. */
function TaskStatusTabs({ status, label, onChange, mobileRunning }: {
  status: string;
  label: string;
  onChange: (status: string) => void;
  mobileRunning?: number;
}) {
  return <div className="nfc-record-segments" role="group" aria-label={label}>
    {QUICK_STATUS_OPTIONS
      .map(({ label: text, value }) => (
      <button key={value} type="button" data-task-status={value} aria-pressed={status === value}
        onClick={() => onChange(value)}>{mobileRunning !== undefined && value === 'running'
          ? `运行中${mobileRunning > 0 ? ' ' + mobileRunning : ''}` : text}</button>
    ))}
  </div>;
}

interface TaskFilters {
  status: string;
  jobType: string;
}

/** Keep mobile filters as a draft, including when a maintenance dialog is opened and closed. */
function TaskToolbarMore({ children, filters, keyword, currentTotal, onApply, onStatusChange, onJobTypeChange, onCleaned }: {
  children: (historyCleanup: React.ReactNode) => React.ReactNode;
  filters: TaskFilters;
  keyword: string;
  currentTotal?: number;
  onApply: (filters: TaskFilters) => void;
  onStatusChange: (value: string) => void;
  onJobTypeChange: (value: string) => void;
  onCleaned: () => void;
}) {
  const { isMobile } = useResponsive();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(filters);
  const filterCount = Number(filters.status !== 'all') + Number(filters.jobType !== 'all');
  const changed = draft.status !== filters.status || draft.jobType !== filters.jobType;
  const { data: estimate, isError: countError } = useQuery({
    queryKey: ['tasksFilterEstimate', draft.status, draft.jobType, keyword, user?.id, user?.role],
    queryFn: () => tasksApi.listTasks({ page: 1, pageSize: 1, status: draft.status, jobType: draft.jobType, keyword }),
    enabled: open && isMobile && (changed || currentTotal === undefined),
    staleTime: 5000,
    gcTime: 30000,
    retry: false,
  });
  const total = !changed && currentTotal !== undefined ? currentTotal : countError ? undefined : estimate?.total;
  const options = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (!open || isMobile) return;
    const closeOutside = (event: Event) => {
      if (!(event.target instanceof Node) || options.current?.contains(event.target) ||
          document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      // WebKit can focus the ancestor ledger between pointerdown and click on a
      // toolbar button after a dialog closes. That click still belongs to the toolbar.
      if (event.type === 'focusin' && options.current && event.target.contains(options.current)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
    };
  }, [isMobile, open]);

  const actions = children(<TaskHistoryCleanupModal compact={isMobile} onCleaned={() => {
    // Only a successful cleanup dismisses the mobile sheet. Cancel preserves its draft.
    if (isMobile) setOpen(false);
    onCleaned();
  }} />);

  return <div ref={options} className="nfc-task-toolbar-more" onKeyDown={event => {
    if (isMobile || event.key !== 'Escape' || !open || !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }}>
    <ConsoleButton ref={trigger} size="sm" className="nfc-task-toolbar-trigger" data-filtered={filterCount > 0 || undefined}
      aria-label="任务筛选与更多操作" title="任务筛选与更多操作" aria-expanded={open}
      aria-haspopup={isMobile ? 'dialog' : undefined} aria-controls={isMobile ? undefined : panelId}
      leadingIcon={<ConsoleIcon name={isMobile ? 'sliders' : 'ellipsis'} size={16} />} onClick={() => {
        if (isMobile) {
          trigger.current?.focus({ preventScroll: true });
          setDraft(filters);
        }
        setOpen(current => !current);
      }}>{isMobile && <>筛选{filterCount > 0 && <span className="nfc-task-filter-badge">{filterCount}</span>}</>}</ConsoleButton>
    {isMobile ? <ConsoleSheet open={open} onClose={() => setOpen(false)} title="筛选与更多操作"
      className="nfc-task-toolbar-sheet" mobileDetents returnFocusFallback={() => trigger.current}
      footer={<div className="nfc-task-toolbar-footer">
        <ConsoleButton size="sm" data-task-reset onClick={() => setDraft({ status: 'all', jobType: 'all' })}>重置</ConsoleButton>
        <ConsoleButton size="sm" variant="primary" data-task-apply onClick={() => {
          if (changed) onApply(draft);
          setOpen(false);
        }}>{total !== undefined ? `查看 ${total.toLocaleString()} 项` : '查看结果'}</ConsoleButton>
      </div>}>
      <div className="nfc-task-toolbar-filters">
        <div className="nfc-task-state-field">
          <span className="nfc-task-sheet-field-label">任务状态</span>
          <details className="nfc-task-extra-states" open={!QUICK_STATUS_OPTIONS.some(option => option.value === draft.status) || undefined}>
            <summary>更多状态<ConsoleIcon name="chevron-down" size={11} /></summary>
            <ConsoleSelect id="nfc-task-status-filter" label="状态"
              value={EXTRA_STATUS_OPTIONS.some(option => option.value === draft.status) ? draft.status : 'all'}
              onChange={status => setDraft(current => ({ ...current, status }))} options={EXTRA_STATUS_OPTIONS} />
          </details>
          <TaskStatusTabs status={draft.status} label="草稿任务状态" onChange={status => setDraft(current => ({ ...current, status }))} />
        </div>
        <ConsoleSelect id="nfc-task-type-filter" label="任务类型" value={draft.jobType}
          onChange={jobType => setDraft(current => ({ ...current, jobType }))} options={JOB_TYPE_OPTIONS} />
      </div>
      {actions}
    </ConsoleSheet> : <div id={panelId} className="nfc-task-toolbar-popover" role="group" aria-label="任务筛选与更多操作"
      hidden={!open}>
      <div className="nfc-task-toolbar-filters">
        <ConsoleSelect id="nfc-task-status-filter" label="状态" value={filters.status}
          onChange={onStatusChange} options={STATUS_OPTIONS} />
        <ConsoleSelect id="nfc-task-type-filter" label="任务类型" value={filters.jobType}
          onChange={onJobTypeChange} options={JOB_TYPE_OPTIONS} />
      </div>
      {actions}
    </div>}
  </div>;
}

/** Use the server's description and matched path in both ledger layouts. */
function taskRecordName(task: TaskItem, keyword: string, admin: boolean) {
  const label = taskTypeLabel(task.job_type);
  const payload = admin && 'payload' in task && task.payload && typeof task.payload === 'object'
    ? task.payload as Record<string, unknown> : undefined;
  const suppliedScope = [payload?.selection, payload?.root, payload?.directory].find((value): value is string => typeof value === 'string');
  const scope = task.history_scopes?.find(path => path.toLowerCase().includes(keyword.toLowerCase())) ?? task.history_scopes?.[0] ?? suppliedScope;
  const description = task.history_description ?? (typeof payload?.name === 'string' ? payload.name : scope?.slice(scope.lastIndexOf('/') + 1));
  const title = description ? `${label} · ${description}` : label;
  return { label, title, scope, description };
}

/** Keep the desktop identifier as its own keyboard-accessible detail trigger. */
function TaskRecordIdentity({ task, selected, keyword, onOpen }: {
  task: TaskItem;
  selected: boolean;
  keyword: string;
  onOpen: (taskId: TaskId, trigger: HTMLButtonElement) => void;
}) {
  const { user } = useAuth();
  const { label, title, scope, description } = taskRecordName(task, keyword, user?.role === 'admin');
  const typeCodeMatches = keyword && label !== task.job_type && task.job_type.toLowerCase().includes(keyword.toLowerCase());
  return (
    <div className="nfc-v2-task-identity">
      <span className="nfc-task-row-icon"><ConsoleIcon name={TASK_ICONS[task.job_type] ?? 'list-checks'} size={17} /></span>
      <div className="nfc-task-row-name">
        <strong title={description ? title : undefined}>{taskMatch(keyword ? title : label, keyword)}</strong>
        <div className="nfc-v2-task-identity-meta">
          <button type="button" className="nfc-table-link nfc-mono nfc-v2-task-id"
            aria-haspopup="dialog" aria-expanded={selected} data-task-detail
            onClick={event => onOpen(task.id, event.currentTarget)}>{taskMatch(`#${task.id}`, keyword)}</button>
          {typeCodeMatches && <span className="nfc-task-history-scope">{taskMatch(task.job_type, keyword)}</span>}
          {!scope && description && <span className="nfc-task-history-scope" title={description}>{taskMatch(description, keyword)}</span>}
          {scope && <span className="nfc-task-history-scope nfc-mono" title={scope}>
            <span aria-hidden="true">· </span>{taskMatch(scope, keyword)}
          </span>}
          {(task.error || task.error_code) && (
            <span className="nfc-table-error nfc-v2-task-error">{task.error_code || '有错误记录'}</span>
          )}
        </div>
      </div>
    </div>
  );
}

/** Use one detail button for the full mobile row, with independent task actions below it. */
function MobileTaskRecord({ task, keyword, selected, finishing, className, status, timestamp, progress, feedback, command, resultLink, onOpen }: {
  task: TaskItem;
  keyword: string;
  selected: boolean;
  finishing?: boolean;
  className: string;
  status: React.ReactNode;
  timestamp: string | null;
  progress: React.ReactNode;
  feedback: React.ReactNode;
  command: React.ReactNode;
  resultLink: React.ReactNode;
  onOpen: (taskId: TaskId, trigger: HTMLButtonElement) => void;
}) {
  const { user } = useAuth();
  const { label, title, scope, description } = taskRecordName(task, keyword, user?.role === 'admin');
  const running = task.status === 'running';
  const live = running || finishing;
  const showProgress = task.status === 'queued' || task.status === 'paused' || task.status === 'cancel_requested';
  const current = task.progress?.current ?? 0;
  const total = task.progress?.total ?? 0;
  const percent = finishing ? 100 : computeProgressPercentage(current, total, task.progress?.percent);
  const detailLabel = keyword ? title : label;
  const path = keyword && scope ? scope : scope?.split('/').filter(Boolean).slice(-2).join(' / ');
  const clock = timestamp && <time dateTime={timestamp} title={formatDateTime(timestamp)}>
    {task.status === 'completed' && '完成 '}{taskClockLabel(timestamp)}
  </time>;
  const speed = getReportedTaskSpeed(task);

  return <article className={'nfc-task-mobile-card' + className}
    data-task-row={String(task.id)} data-task-running={running || undefined} data-task-finishing={finishing || undefined}>
    <button type="button" className="nfc-task-mobile-entry" aria-haspopup="dialog" aria-expanded={selected}
      aria-label={`查看详情 #${task.id} · ${title}`} data-task-detail onClick={event => onOpen(task.id, event.currentTarget)}>
      <span className="nfc-task-row-icon"><ConsoleIcon
        name={finishing ? 'check-circle' : running ? 'activity'
          : task.job_type === 'media-organizer-batch' ? 'workflow' : TASK_ICONS[task.job_type] ?? 'list-checks'} size={16} /></span>
      <span className="nfc-task-mobile-entry-copy">
        <strong title={title}>{taskMatch(detailLabel, keyword)}</strong>
        <span title={scope} className="nfc-task-mobile-entry-meta">
          {live && description ? <>{taskMatch(description, keyword)} · {task.job_type === 'media-organizer-batch' ? '执行整理' : label}</>
            : <>{path ? taskMatch(path, keyword) : description && taskMatch(description, keyword)}
              {(path || description) && ' · '}
              {!keyword && task.status === 'completed' && total > 0 && current === total
                ? <span title={timestamp ? formatDateTime(timestamp) : undefined}>{total.toLocaleString()} 项</span> : clock}</>}
          <span className={'nfc-task-mobile-entry-id' + (keyword ? '' : ' nfc-task-id-assistive')}> · #{task.id}</span>
        </span>
      </span>
      {finishing ? <strong className="nfc-task-mobile-live-value" role="status">已完成</strong>
        : live && percent !== null ? <strong className="nfc-task-mobile-live-value">{percent}%</strong> : status}
      {!live && <ConsoleIcon name="chevron-right" size={13} />}
    </button>
    {live ? <div className="nfc-task-mobile-live-progress">
      {percent !== null && <ProgressMotionTrack value={percent}>
        <progress className="nfc-v2-native-progress" max={100} value={percent}
          aria-label="任务完成进度">{percent}%</progress>
      </ProgressMotionTrack>}
      <div><span>{total > 0 ? `${current.toLocaleString()} / ${total.toLocaleString()} 项`
        : current > 0 ? `${current.toLocaleString()} 项` : '进度未知'}{finishing && ' · 归入最近记录'}</span>
        <span title={!finishing ? speed || task.progress?.message || undefined : undefined}>
          {finishing ? '100%' : speed || task.progress?.message || '正在执行'}
        </span></div>
    </div> : showProgress && <div className="nfc-mobile-record-progress">{progress}</div>}
    {!finishing && resultLink}
    {!finishing && task.status !== 'completed' && feedback}
    {!finishing && command && <div className="nfc-mobile-record-actions">{command}</div>}
  </article>;
}

export const TasksPage: React.FC = () => {
  useTitle('任务中心');
  const { isMobile } = useResponsive();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const showOrganizerResult = user?.role === 'admin';
  const { feedbackById, dispatch } = useTaskRowActions();

  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const page = positivePage(searchParams.get('page'), 1);
  const pageSize = Math.min(200, positivePage(searchParams.get('page_size'), 50));
  const statusFilter = searchParams.get('status') || 'all';
  const jobTypeFilter = searchParams.get('job_type') || 'all';
  const keyword = (searchParams.get('q') || '').slice(0, SEARCH_MAX_LENGTH).trim();
  const selectedTaskId = sqliteIdText(searchParams.get('task'));
  const logsOnly = selectedTaskId !== null && searchParams.get('view') === 'logs';
  const returnToFiles = fileWorkspaceReturn(location.state);
  const [searchDraft, setSearchDraft] = useState({ keyword, value: keyword });
  const [composingSearch, setComposingSearch] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const search = searchDraft.keyword === keyword ? searchDraft.value : keyword;
  const pendingKeyword = search.trim();
  const searchPending = pendingKeyword !== keyword;

  // Reset an uncommitted draft when a different URL is restored through browser history.
  if (searchDraft.keyword !== keyword) setSearchDraft({ keyword, value: keyword });

  /** Set list parameters without disturbing the task link or its return destination. */
  const updateListParams = useCallback((values: Record<string, string | undefined>) => {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) next.delete(key);
      else next.set(key, value);
    }
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true, state: location.state });
    }
  }, [location.state, searchParams, setSearchParams]);

  /** Apply the search and restart the filtered ledger at page one. */
  const commitSearch = useCallback((value: string) => {
    if (value !== keyword) updateListParams({ q: value || undefined, page: undefined });
  }, [keyword, updateListParams]);

  useEffect(() => {
    if (!searchPending || composingSearch) return;
    const timer = setTimeout(() => commitSearch(pendingKeyword), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [commitSearch, composingSearch, pendingKeyword, searchPending]);

  /** Put drawer selection in the URL so reload and browser Back restore the shown record. */
  function openTaskDetail(taskId: TaskId, trigger?: HTMLButtonElement, logs = false) {
    const nextId = sqliteIdText(taskId);
    if (!nextId || (nextId === selectedTaskId && logs === logsOnly)) return;
    // WebKit does not focus mouse-activated buttons by default. Let the
    // shared drawer capture the exact opener just like keyboard activation.
    trigger?.focus({ preventScroll: true });
    rememberTask(nextId);
    const next = new URLSearchParams(searchParams);
    next.set('task', nextId);
    if (logs) next.set('view', 'logs');
    else if (next.get('view') === 'logs') next.delete('view');
    setSearchParams(next, {
      replace: selectedTaskId !== null && !logs,
      state: { fileWorkspaceReturn: returnToFiles, taskListKey: listEntryKey,
        taskFromList: logs || selectedTaskId === null || location.state?.taskFromList === true },
    });
  }

  /** A deep link closes into the list; an in-list opener returns to its history entry. */
  function closeTaskDetail() {
    if (location.state?.taskFromList === true) {
      navigate(-1);
      return;
    }
    if (searchParams.has('task')) {
      const next = new URLSearchParams(searchParams);
      next.delete('task');
      if (next.get('view') === 'logs') next.delete('view');
      setSearchParams(next, { replace: true, state: { fileWorkspaceReturn: returnToFiles } });
    }
  }

  const listKey = ['tasksList', page, pageSize, statusFilter, jobTypeFilter, keyword, user?.id, user?.role];
  const { data, dataUpdatedAt, isLoading, isError, error, refetch, isRefetchError, isPlaceholderData, fetchStatus } = useQuery({
    queryKey: listKey,
    enabled: !searchPending,
    queryFn: () =>
      tasksApi.listTasks({
        page,
        pageSize,
        status: statusFilter === 'all' ? undefined : statusFilter,
        jobType: jobTypeFilter === 'all' ? undefined : jobTypeFilter,
        keyword,
      }),
    // Keep same-filter pagination mounted without keeping operations from the previous page visible.
    placeholderData: (previous, previousQuery) => previous && previousQuery?.queryKey[3] === statusFilter &&
      previousQuery.queryKey[4] === jobTypeFilter && previousQuery.queryKey[5] === keyword &&
      previousQuery.queryKey[6] === user?.id && previousQuery.queryKey[7] === user?.role
      ? { items: [], total: previous.total, page, page_size: pageSize } : undefined,
    refetchInterval: (query) => {
      const items = query.state.data?.items || [];
      const hasActive = items.some(
        (j) => j.status === 'queued' || j.status === 'running' || j.status === 'cancel_requested'
      );
      return hasActive ? 3000 : false;
    },
  });

  /** Reset paging for each filter change while leaving the search intact. */
  const handleStatusFilterChange = (val: string) => updateListParams({ status: val === 'all' ? undefined : val, page: undefined });

  /** Use the selected job kind in combination with search and status. */
  const handleJobTypeFilterChange = (val: string) => updateListParams({ job_type: val === 'all' ? undefined : val, page: undefined });

  /** Commit both mobile draft filters in one URL update and restart paging. */
  const applyMobileFilters = ({ status, jobType }: TaskFilters) => updateListParams({
    status: status === 'all' ? undefined : status,
    job_type: jobType === 'all' ? undefined : jobType,
    page: undefined,
  });

  /** Keep the numbered list addressable when opening a task or returning from another route. */
  const changePage = (nextPage: number, nextSize: number) => updateListParams({
    page: nextPage > 1 && nextSize === pageSize ? String(nextPage) : undefined,
    page_size: nextSize === 50 ? undefined : String(nextSize),
  });

  /** Leave the open drawer and give the paginator the latest filtered total. */
  const handleDeleted = (taskId: TaskId) => {
    void queryClient.invalidateQueries({ queryKey: ['tasksFilterEstimate'] });
    if (selectedTaskId !== null && String(selectedTaskId) === String(taskId)) {
      closeTaskDetail();
    } else if (page > 1 && data?.items?.length === 1) {
      changePage(page - 1, pageSize);
    }
  };

  const isFiltered = statusFilter !== 'all' || jobTypeFilter !== 'all';
  const loading = isLoading || isPlaceholderData || searchPending;
  const hasSnapshot = !loading && Boolean(data);
  const failed = isError && !(hasSnapshot && isRefetchError && canKeepTaskSnapshot(error));
  const connection = useTaskConnection(searchPending ? null : JSON.stringify(listKey),
    hasSnapshot && !failed ? dataUpdatedAt : 0, hasSnapshot && !failed && (isRefetchError || fetchStatus === 'paused'), refetch);
  const snapshotInterrupted = connection.state === 'reconnecting';
  const items = loading || failed ? NO_TASK_ITEMS : data?.items ?? NO_TASK_ITEMS;
  // Scope the shortcut to the filtered ledger. Other tasks have their own log launcher in the inspector.
  const logTask = items.find(item => item.status === 'running') ?? items[0];
  const handoffContext = isMobile && !loading && !failed && statusFilter === 'all'
    ? JSON.stringify([page, pageSize, jobTypeFilter, keyword, user?.id, user?.role]) : null;
  const handoff = useTaskCompletionHandoff(workspace, handoffContext, items);
  const { listEntryKey, rememberTask, selectedRowId } = useTaskHistoryPosition(workspace, Boolean(data) && !loading && !failed,
    user?.id, selectedTaskId);
  const noItemsTitle = keyword || isFiltered ? '没有匹配的任务' : '暂无任务记录';
  const noItemsDescription = keyword ? '请调整关键词或清除筛选。' : isFiltered
    ? '请尝试切换状态或类型。' : '扫描、索引或执行计划生成的任务会显示在这里。';

  const taskCount = data?.total ?? 0;
  const showPagination = taskCount > 0 && (!isMobile || page > 1 || taskCount > Math.min(pageSize, 20));
  const pagination = !failed && !isLoading && !searchPending && showPagination && (
    <ConsolePagination
      page={page}
      pageSize={pageSize}
      total={taskCount}
      pageSizes={[20, 50, 100, 200]}
      onChange={changePage}
    />
  );

  const rows = items.map(task => {
    const id = sqliteIdText(task.id);
    const selected = selectedTaskId !== null && id === selectedTaskId;
    const feedback = id && !snapshotInterrupted ? feedbackById[id] : undefined;
    const rowProps = { task, feedback, onAction: (item: TaskItem, action: 'pause' | 'resume') => { void dispatch(item, action); } };
    const result = showOrganizerResult && task.job_type === 'media-organizer-batch' && task.status === 'completed'
      ? task.organizer_result : undefined;
    // Do not fan out requests for every historical report. Only show a count from this session's actual preview.
    const completedPreview = showOrganizerResult && task.job_type === 'media-organizer-preview' && task.status === 'completed' && id;
    const preview = completedPreview ? queryClient.getQueryData<MediaBatchPreview>(['mediaOrganizerPreview', id, 1, 25, 'all']) : null;
    const blocked = preview?.status === 'completed' && preview.job_id === id && !preview.batch_job_id
      ? preview.summary?.blocked_count : 0;
    const issues = blocked || (result?.conflicts_available && result.conflict_count) || 0;
    const target = id && (completedPreview || (isMobile && issues))
      ? new URLSearchParams({ operation: 'media-organize', [completedPreview ? 'preview' : 'batch']: id }) : null;
    if (issues) target?.set(completedPreview ? 'preview_filter' : 'result', completedPreview ? 'blocked' : 'conflict');
    const resultLink = target && !snapshotInterrupted ? <Link className="nfc-paper-task-result" data-issue={!!issues || undefined}
      to={'/batch?' + target} state={returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined}>
      <ConsoleIcon name={issues ? 'info' : 'folder-open'} size={14} />
      {issues ? `${issues.toLocaleString()} 处冲突` : '查看预览'}<ConsoleIcon name="chevron-right" size={13} />
    </Link> : null;
    const hasFeedback = Boolean(getTaskRowActionFailure(task, feedback) || (result && !keyword));
    const timestamp = task.finished_at ?? task.heartbeat_at ?? task.started_at ?? task.created_at;
    const updated = formatDateTime(timestamp);
    return {
      task, selected, timestamp, resultLink,
      className: id !== null && id === selectedRowId ? ' nfc-record-selected' : '',
      updated: timestamp ? <time dateTime={timestamp} title={updated}>{updated.slice(5, 16)}</time> : '—',
      identity: <TaskRecordIdentity task={task} selected={selected} keyword={keyword} onOpen={openTaskDetail} />,
      status: <StatusBadge status={task.status} label={task.status === 'running' ? '进行中' : undefined} />,
      progress: resultLink && completedPreview ? <div className="nfc-paper-task-summary">
        {task.progress.total > 0 && <span>{task.progress.total.toLocaleString()} 项</span>}{resultLink}
      </div> : result && keyword ? <span className="nfc-task-history-result">
        <strong>完成 {result.success_count.toLocaleString()} 项</strong> · 跳过 {result.skipped_count.toLocaleString()} 项
        {result.conflict_count > 0 && ` · 冲突 ${result.conflict_count.toLocaleString()} 项`}
        {result.failed_count > 0 && ` · 失败 ${result.failed_count.toLocaleString()} 项`}
      </span> : task.status === 'completed' && task.progress.total > 0 && task.progress.current === task.progress.total && !result
        ? <span className="nfc-paper-task-count" title={task.progress.message || undefined}>{task.progress.current.toLocaleString()} 项</span>
        : <TaskProgress progress={task.progress} status={task.status} compact reportedSpeed={getReportedTaskSpeed(task)} />,
      command: !snapshotInterrupted && getTaskRowCommand(task, feedback) ? <TaskRowCommand {...rowProps} /> : null,
      feedback: hasFeedback ? <TaskRowFeedback {...rowProps} showOrganizerResult={showOrganizerResult} /> : null,
    };
  });
  const mobileRows = new Map(isMobile ? rows.map(row => [String(row.task.id), row]) : []);
  const activeIds = new Set(handoff.liveIds);
  const arrivedIds = new Set(handoff.arrivedIds);
  const activeRows = handoff.liveIds.flatMap(id => mobileRows.get(id) ?? []);
  const historyRows = [...handoff.arrivedIds.flatMap(id => mobileRows.get(id) ?? []),
    ...rows.filter(row => isMobile && !activeIds.has(String(row.task.id)) && !arrivedIds.has(String(row.task.id)))];
  /** Keep the same record key while a running card holds the completed state. */
  const mobileRecord = (row: typeof rows[number]) => (
    <MobileTaskRecord key={row.task.id} {...row} finishing={handoff.finishing.has(String(row.task.id))}
      keyword={keyword} onOpen={openTaskDetail} />
  );

  const bodyStatus = failed ? (
    <ConsoleEmpty title="暂时无法显示任务" description="请先恢复任务服务连接，已有任务不会受到影响。" />
  ) : loading ? (
    <div className="nfc-v2-task-loading" role="status">正在加载任务列表…</div>
  ) : rows.length === 0 ? (
    <ConsoleEmpty title={noItemsTitle} description={noItemsDescription} />
  ) : null;
  return (
    <div ref={workspace} className="nfc-operations-page nfc-tasks-page nfc-page-layout-ledger nfc-v2-tasks-page nfc-record-workspace">
      <PageHeader title="任务中心" description={failed || loading ? '查看执行进度与历史记录' :
        <span className="nfc-paper-scope-path">{logTask && sqliteIdText(logTask.id) ?
          <button type="button" className="nfc-paper-log-launch" aria-haspopup="dialog"
            title={`${taskTypeLabel(logTask.job_type)} #${logTask.id}`}
            onClick={event => openTaskDetail(logTask.id, event.currentTarget, true)}><Logs size={16} />实时日志</button>
          : <ConsoleIcon name="activity" size={16} />}
          <span>{keyword || isFiltered ? '匹配 ' : '共 '}{taskCount.toLocaleString()} 条记录</span></span>} />

      <TaskConnectionNotice state={connection.state} updatedAt={dataUpdatedAt}
        retrying={connection.retrying} onRetry={connection.retry} returnFocus={() => refreshButton.current} />
      {failed && (
        <div className="nfc-v2-task-alert nfc-page-alert" role="alert">
          <ConsoleIcon name="x" size={19} />
          <div>
            <strong>任务列表加载失败</strong>
            <p>{error instanceof Error ? error.message : '无法连接到任务服务，请检查 NAS 服务端状态'}</p>
          </div>
          <ConsoleButton size="sm" loading={connection.retrying} onClick={connection.retry}>重试</ConsoleButton>
        </div>
      )}

      <DataPanel
        id="nfc-task-queue"
        title="任务队列"
        action={<span className="nfc-panel-count">{failed || loading ? '—' : data?.total ?? 0} 项</span>}
        className="nfc-panel-flush nfc-task-queue-panel"
        variant="dense"
      >
        <div className="nfc-task-history-toolbar">
          <ActionBar className="nfc-filter-bar nfc-v2-task-filter-bar">
            {!isMobile && <TaskStatusTabs status={statusFilter} label="任务快捷筛选" onChange={handleStatusFilterChange} />}
            <div className="nfc-task-queue-tools">
              <div className="nfc-task-search-box" data-active={Boolean(search) || undefined}>
                <ConsoleIcon name="search" size={15} />
                <input ref={searchInput} type="search" aria-label="搜索全部任务历史" placeholder={isMobile ? '搜索任务或路径' : '搜索任务、路径'}
                  maxLength={SEARCH_MAX_LENGTH} value={search}
                  onChange={event => setSearchDraft({ keyword, value: event.currentTarget.value })}
                  onCompositionStart={() => setComposingSearch(true)} onCompositionEnd={() => setComposingSearch(false)}
                  onKeyDown={event => {
                    if (event.key === 'Enter' && !composingSearch && !event.nativeEvent.isComposing) commitSearch(pendingKeyword);
                  }} />
                {search && <button type="button" className="nfc-task-search-clear" aria-label="清除搜索" onClick={() => {
                  setSearchDraft({ keyword, value: '' });
                  commitSearch('');
                  searchInput.current?.focus({ preventScroll: true });
                }}><ConsoleIcon name="x" size={13} /></button>}
                <span className="nfc-task-search-scope" aria-hidden="true">全部历史</span>
              </div>
              {!isMobile && <ConsoleSelect id="nfc-task-quick-type" label="按任务类型筛选" className="nfc-paper-task-type"
                value={jobTypeFilter} onChange={handleJobTypeFilterChange} options={JOB_TYPE_OPTIONS} />}
              <TaskToolbarMore filters={{ status: statusFilter, jobType: jobTypeFilter }} keyword={keyword}
                currentTotal={failed || loading ? undefined : data?.total}
                onCleaned={() => { changePage(1, pageSize); closeTaskDetail(); }}
                onApply={applyMobileFilters} onStatusChange={handleStatusFilterChange} onJobTypeChange={handleJobTypeFilterChange}>
                {historyCleanup => <div className="nfc-task-toolbar-actions" aria-label="任务维护">
                  {isMobile && <span className="nfc-task-sheet-field-label">维护</span>}
                  {returnToFiles && <Link className="nfc-console-button nfc-console-button-secondary nfc-console-button-sm"
                    to={returnToFiles} state={{ restoreFileWorkspace: true }}>
                    <ConsoleIcon name="arrow-left" size={16} />返回文件空间
                  </Link>}
                  {showOrganizerResult && <OrganizerReportInventory compactLauncher={isMobile} />}
                  {!isMobile && historyCleanup}
                  <details className="nfc-task-worker-details">
                    <summary><ConsoleIcon name="activity" size={15} />调度 Worker 状态
                      {isMobile && <ConsoleIcon name="chevron-right" size={13} className="nfc-task-maintenance-chevron" />}
                    </summary>
                    <WorkerStatusCard />
                  </details>
                  {isMobile && historyCleanup}
                </div>}
              </TaskToolbarMore>
              <ConsoleButton ref={refreshButton} className="nfc-paper-task-refresh" loading={connection.retrying && connection.state === null}
                disabled={searchPending} aria-label="刷新" title="刷新任务" size="sm" variant="ghost"
                leadingIcon={<ConsoleIcon name="refresh" size={17} />} onClick={connection.retry} />
              <ConsoleButton className="nfc-paper-task-queue" variant={isMobile ? 'secondary' : 'primary'} size="sm"
                aria-label="查看任务队列" leadingIcon={<ConsoleIcon name="list-checks" size={17} />}
                onClick={() => window.dispatchEvent(new Event('nfc:show-queue'))}>{isMobile ? undefined : '任务队列'}</ConsoleButton>
            </div>
            {isMobile && <TaskStatusTabs status={statusFilter} label="任务快捷筛选" mobileRunning={activeRows.length}
              onChange={handleStatusFilterChange} />}
          </ActionBar>
          <div className="nfc-task-history-summary" data-mobile-visible={Boolean(keyword || isFiltered || failed) || undefined}>
            <div className="nfc-task-history-filters">
              {jobTypeFilter !== 'all' && <span className="nfc-task-history-filter">
                <ConsoleIcon name="sliders" size={12} />类型 · {taskTypeLabel(jobTypeFilter)}
              </span>}
              {!QUICK_STATUS_OPTIONS.some(option => option.value === statusFilter) && <span className="nfc-task-history-filter">
                {STATUS_OPTIONS.find(option => option.value === statusFilter)?.label ?? statusFilter}
              </span>}
              {isFiltered && <ConsoleButton variant="ghost" size="sm" onClick={() =>
                updateListParams({ status: undefined, job_type: undefined, page: undefined })}>清除筛选</ConsoleButton>}
            </div>
            <div className="nfc-task-search-count" role="status">
              {failed ? '任务记录暂不可用' : loading ? '正在查询任务记录…' : <>
                <strong>{keyword ? '找到' : '共'} {data?.total ?? 0} 条</strong><span> · 按更新时间排序</span>
              </>}
            </div>
          </div>
        </div>

        <ResponsiveDataView
          desktop={
            <div className="nfc-v2-task-table-scroll">
              <table className="nfc-v2-task-table">
                <thead><tr>
                  <th scope="col">任务</th>
                  <th scope="col">状态</th>
                  <th scope="col">处理结果</th>
                  <th scope="col" className="nfc-task-updated">更新时间</th>
                  <th scope="col">操作</th>
                </tr></thead>
                <tbody>
                  {bodyStatus && <tr className="nfc-task-list-state-row"><td colSpan={5}>{bodyStatus}</td></tr>}
                  {rows.map(row => {
                    const { task, selected } = row;
                    return (<React.Fragment key={task.id}>
                      <tr data-task-row={String(task.id)} className={'nfc-task-list-row' + row.className}>
                        <td>{row.identity}</td>
                        <td>{row.status}</td>
                        <td className="nfc-v2-task-progress-cell">
                          {row.progress}
                        </td>
                        <td className="nfc-task-updated">{row.updated}</td>
                        <td><div className="nfc-row-actions">
                          {row.command ?? <ConsoleButton size="sm" variant="secondary" aria-haspopup="dialog" aria-expanded={selected}
                            leadingIcon={<ConsoleIcon name="arrow-right" size={15} />}
                            onClick={event => openTaskDetail(task.id, event.currentTarget)}>查看详情</ConsoleButton>}
                          {!keyword && getTaskDeleteAvailability(task).enabled && <TaskDeleteButton task={task} size="small" type="text" iconOnly
                            disabled={snapshotInterrupted}
                            onSuccess={() => handleDeleted(task.id)} />}
                        </div></td>
                      </tr>
                      {row.feedback && <tr className="nfc-task-list-feedback-row"><td colSpan={5}>{row.feedback}</td></tr>}
                    </React.Fragment>);
                  })}
                </tbody>
              </table>
            </div>
          }
          mobile={
            bodyStatus || <div className="nfc-mobile-record-list">
              {activeRows.length > 0 && <section className="nfc-task-mobile-live" aria-label="本页运行中任务">
                {activeRows.map(mobileRecord)}
              </section>}
              {historyRows.length > 0 && <section className="nfc-task-mobile-history" aria-labelledby="nfc-task-history-heading">
                <header data-task-history-heading><h2 id="nfc-task-history-heading">最近记录</h2><span>{historyRows.length} 项</span></header>
                <div className="nfc-task-mobile-history-rows">{historyRows.map(mobileRecord)}</div>
              </section>}
            </div>
          }
        />
        {pagination}
      </DataPanel>

      <TaskDetailDrawer
        taskId={selectedTaskId}
        logsOnly={logsOnly}
        onOpenLogs={(taskId, trigger) => openTaskDetail(taskId, trigger, true)}
        open={selectedTaskId !== null}
        listActionPending={Boolean(selectedTaskId && feedbackById[selectedTaskId]?.phase === 'pending')}
        onClose={closeTaskDetail}
        onViewTask={openTaskDetail}
        returnToFiles={returnToFiles}
        returnFocusFallback={taskQueueFocusTarget}
      />
    </div>
  );
};
