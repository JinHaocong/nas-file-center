import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { WorkerStatusCard } from '../../components/tasks/WorkerStatusCard';
import { TaskProgress } from '../../components/tasks/TaskProgress';
import { TaskDetailDrawer } from '../../components/tasks/TaskDetailDrawer';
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

import { tasksApi } from '../../api/tasks';
import { useAuth } from '../../contexts/AuthContext';
import { fileWorkspaceReturn } from '../../components/layout/navItems';
import { getReportedTaskSpeed } from '../../components/tasks/task_utils';
import { getTaskDeleteAvailability } from '../../components/tasks/task_cleanup';
import { useTaskRowActions } from '../../components/tasks/useTaskRowActions';
import { useResponsive } from '../../hooks/useResponsive';
import { useTitle } from '../../hooks/useTitle';
import { formatDateTime } from '../../utils/format';
import { sqliteIdText } from '../../utils/sqliteId';
import { taskTypeLabel } from '../../utils/taskTypeLabel';
import { useTaskHistoryPosition } from './useTaskHistoryPosition';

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
  { label: taskTypeLabel('media-organizer-batch'), value: 'media-organizer-batch' },
  { label: taskTypeLabel('fclones-scan'), value: 'fclones-scan' },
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

const TASK_ICONS: Record<string, ConsoleIconName> = {
  'media-analysis': 'file-search', 'media-integrity-verify': 'file-check', 'media-organizer-batch': 'layers',
  'media-organizer-preview': 'folder-open', 'fclones-scan': 'search', 'index-root': 'database',
  'workflow-quick-run': 'workflow', 'workflow-scheduled': 'workflow', 'cloud-copy': 'cloud',
};

const SEARCH_DELAY_MS = 260;
const SEARCH_MAX_LENGTH = 200;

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

/** Return focus to the queue if the detail was opened by a link or its launcher is gone. */
function taskQueueFocusTarget() {
  return document.getElementById('nfc-task-queue');
}

/** Keep filters and maintenance accessible without competing with refresh or task search. */
function TaskToolbarMore({ children, filtered }: { children: React.ReactNode; filtered: boolean }) {
  const { isMobile } = useResponsive();
  const [open, setOpen] = useState(false);
  const options = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  useEffect(() => {
    if (!open || isMobile) return;
    const closeOutside = (event: Event) => {
      if (!(event.target instanceof Node) || options.current?.contains(event.target) ||
          document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
    };
  }, [isMobile, open]);

  return <div ref={options} className="nfc-task-toolbar-more" onKeyDown={event => {
    if (isMobile || event.key !== 'Escape' || !open || !event.currentTarget.contains(event.target as Node)) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }}>
    <ConsoleButton ref={trigger} size="sm" className="nfc-task-toolbar-trigger" data-filtered={filtered || undefined}
      aria-label="任务筛选与更多操作" title="任务筛选与更多操作" aria-expanded={open}
      aria-haspopup={isMobile ? 'dialog' : undefined} aria-controls={isMobile ? undefined : panelId}
      leadingIcon={<ConsoleIcon name="ellipsis" size={17} />} onClick={() => {
        if (isMobile) trigger.current?.focus({ preventScroll: true });
        setOpen(current => !current);
      }} />
    {isMobile ? <ConsoleSheet open={open} onClose={() => setOpen(false)} title="任务筛选与更多操作"
      className="nfc-task-toolbar-sheet" mobileDetents returnFocusFallback={() => trigger.current}>
      {children}
    </ConsoleSheet> : <div id={panelId} className="nfc-task-toolbar-popover" role="group" aria-label="任务筛选与更多操作"
      hidden={!open}>{children}</div>}
  </div>;
}

/** Render the same record identity and detail trigger in the table and on mobile. */
function TaskRecordIdentity({ task, selected, keyword, onOpen }: {
  task: TaskItem;
  selected: boolean;
  keyword: string;
  onOpen: (taskId: TaskId, trigger: HTMLButtonElement) => void;
}) {
  const label = taskTypeLabel(task.job_type);
  const scope = task.history_scopes?.find(path => path.toLowerCase().includes(keyword.toLowerCase())) ?? task.history_scopes?.[0];
  const description = task.history_description ?? scope?.slice(scope.lastIndexOf('/') + 1);
  const title = description ? `${label} · ${description}` : label;
  const typeCodeMatches = keyword && label !== task.job_type && task.job_type.toLowerCase().includes(keyword.toLowerCase());
  return (
    <div className="nfc-v2-task-identity">
      <span className="nfc-task-row-icon"><ConsoleIcon name={TASK_ICONS[task.job_type] ?? 'list-checks'} size={17} /></span>
      <div className="nfc-task-row-name">
        <strong title={description ? title : undefined}>{taskMatch(title, keyword)}</strong>
        <div className="nfc-v2-task-identity-meta">
          <button type="button" className="nfc-table-link nfc-mono nfc-v2-task-id"
            aria-haspopup="dialog" aria-expanded={selected}
            onClick={event => onOpen(task.id, event.currentTarget)}>{taskMatch(`#${task.id}`, keyword)}</button>
          {typeCodeMatches && <span className="nfc-task-history-scope">{taskMatch(task.job_type, keyword)}</span>}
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

export const TasksPage: React.FC = () => {
  useTitle('任务中心');
  const { user } = useAuth();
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
  const returnToFiles = fileWorkspaceReturn(location.state);
  const [searchDraft, setSearchDraft] = useState({ keyword, value: keyword });
  const [composingSearch, setComposingSearch] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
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
  function openTaskDetail(taskId: TaskId, trigger?: HTMLButtonElement) {
    const nextId = sqliteIdText(taskId);
    if (!nextId || nextId === selectedTaskId) return;
    // WebKit does not focus mouse-activated buttons by default. Let the
    // shared drawer capture the exact opener just like keyboard activation.
    trigger?.focus({ preventScroll: true });
    rememberTask(nextId);
    const next = new URLSearchParams(searchParams);
    next.set('task', nextId);
    setSearchParams(next, {
      replace: selectedTaskId !== null,
      state: { fileWorkspaceReturn: returnToFiles, taskListKey: listEntryKey,
        taskFromList: selectedTaskId === null || location.state?.taskFromList === true },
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
      setSearchParams(next, { replace: true, state: { fileWorkspaceReturn: returnToFiles } });
    }
  }

  const { data, isLoading, isError, error, refetch, isFetching, isPlaceholderData } = useQuery({
    queryKey: ['tasksList', page, pageSize, statusFilter, jobTypeFilter, keyword, user?.id, user?.role],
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

  /** Keep the numbered list addressable when opening a task or returning from another route. */
  const changePage = (nextPage: number, nextSize: number) => updateListParams({
    page: nextPage > 1 && nextSize === pageSize ? String(nextPage) : undefined,
    page_size: nextSize === 50 ? undefined : String(nextSize),
  });

  /** Leave the open drawer and give the paginator the latest filtered total. */
  const handleDeleted = (taskId: TaskId) => {
    if (selectedTaskId !== null && String(selectedTaskId) === String(taskId)) {
      closeTaskDetail();
    } else if (page > 1 && data?.items?.length === 1) {
      changePage(page - 1, pageSize);
    }
  };

  const isFiltered = statusFilter !== 'all' || jobTypeFilter !== 'all';
  const items: TaskItem[] = isError ? [] : data?.items || [];
  const loading = isLoading || isPlaceholderData || searchPending;
  const { listEntryKey, rememberTask, selectedRowId } = useTaskHistoryPosition(workspace, Boolean(data) && !loading && !isError,
    user?.id, selectedTaskId);
  const noItemsTitle = keyword || isFiltered ? '没有匹配的任务' : '暂无任务记录';
  const noItemsDescription = keyword ? '请调整关键词或清除筛选。' : isFiltered
    ? '请尝试切换状态或类型。' : '扫描、索引或执行计划生成的任务会显示在这里。';

  const pagination = !isError && !isLoading && !searchPending && (data?.total || 0) > 0 && (
    <ConsolePagination
      page={page}
      pageSize={pageSize}
      total={data?.total || 0}
      pageSizes={[20, 50, 100, 200]}
      onChange={changePage}
    />
  );

  const rows = (loading ? [] : items).map(task => {
    const id = sqliteIdText(task.id);
    const selected = selectedTaskId !== null && id === selectedTaskId;
    const feedback = id ? feedbackById[id] : undefined;
    const rowProps = { task, feedback, onAction: (item: TaskItem, action: 'pause' | 'resume') => { void dispatch(item, action); } };
    const result = showOrganizerResult && task.job_type === 'media-organizer-batch' && task.status === 'completed'
      ? task.organizer_result : undefined;
    const hasFeedback = Boolean(getTaskRowActionFailure(task, feedback) || (result && !keyword));
    const timestamp = task.finished_at ?? task.heartbeat_at ?? task.started_at ?? task.created_at;
    const updated = formatDateTime(timestamp);
    return {
      task, selected, className: id !== null && id === selectedRowId ? ' nfc-record-selected' : '',
      updated: timestamp ? <time dateTime={timestamp} title={updated}>{updated.slice(5, 16)}</time> : '—',
      identity: <TaskRecordIdentity task={task} selected={selected} keyword={keyword} onOpen={openTaskDetail} />,
      status: <StatusBadge status={task.status} label={task.status === 'running' ? '进行中' : undefined} />,
      progress: result && keyword ? <span className="nfc-task-history-result">
        <strong>完成 {result.success_count.toLocaleString()} 项</strong> · 跳过 {result.skipped_count.toLocaleString()} 项
        {result.conflict_count > 0 && ` · 冲突 ${result.conflict_count.toLocaleString()} 项`}
        {result.failed_count > 0 && ` · 失败 ${result.failed_count.toLocaleString()} 项`}
      </span> : <TaskProgress progress={task.progress} status={task.status} compact reportedSpeed={getReportedTaskSpeed(task)} />,
      command: getTaskRowCommand(task, feedback) ? <TaskRowCommand {...rowProps} /> : null,
      feedback: hasFeedback ? <TaskRowFeedback {...rowProps} showOrganizerResult={showOrganizerResult} /> : null,
    };
  });

  const bodyStatus = isError ? (
    <ConsoleEmpty title="暂时无法显示任务" description="请先恢复任务服务连接，已有任务不会受到影响。" />
  ) : loading ? (
    <div className="nfc-v2-task-loading" role="status">正在加载任务列表…</div>
  ) : rows.length === 0 ? (
    <ConsoleEmpty title={noItemsTitle} description={noItemsDescription} />
  ) : null;

  return (
    <div ref={workspace} className="nfc-operations-page nfc-tasks-page nfc-page-layout-ledger nfc-v2-tasks-page nfc-record-workspace">
      <PageHeader title="任务中心" actions={<ConsoleButton loading={isFetching}
        leadingIcon={<ConsoleIcon name="refresh" size={16} />} onClick={() => refetch()}>刷新</ConsoleButton>} />

      {isError && (
        <div className="nfc-v2-task-alert nfc-page-alert" role="alert">
          <ConsoleIcon name="x" size={19} />
          <div>
            <strong>任务列表加载失败</strong>
            <p>{error instanceof Error ? error.message : '无法连接到任务服务，请检查 NAS 服务端状态'}</p>
          </div>
          <ConsoleButton size="sm" onClick={() => refetch()}>重试</ConsoleButton>
        </div>
      )}

      <DataPanel
        id="nfc-task-queue"
        title="任务队列"
        action={<span className="nfc-panel-count">{isError || loading ? '—' : data?.total ?? 0} 项</span>}
        className="nfc-panel-flush nfc-task-queue-panel"
        variant="dense"
      >
        <div className="nfc-task-history-toolbar">
          <ActionBar className="nfc-filter-bar nfc-v2-task-filter-bar">
            <div className="nfc-record-segments" role="group" aria-label="任务快捷筛选">
              {QUICK_STATUS_OPTIONS.map(({ label, value }) => (
                <button key={value} type="button" aria-pressed={statusFilter === value}
                  onClick={() => handleStatusFilterChange(value)}>{label}</button>
              ))}
            </div>
            <div className="nfc-task-queue-tools">
              <div className="nfc-task-search-box" data-active={Boolean(search) || undefined}>
                <ConsoleIcon name="search" size={15} />
                <input ref={searchInput} type="search" aria-label="搜索全部任务历史" placeholder="搜索任务"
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
              <TaskToolbarMore filtered={isFiltered}>
                <div className="nfc-task-toolbar-filters">
                  <ConsoleSelect id="nfc-task-status-filter" label="状态" value={statusFilter}
                    onChange={handleStatusFilterChange} options={STATUS_OPTIONS} />
                  <ConsoleSelect id="nfc-task-type-filter" label="任务类型" value={jobTypeFilter}
                    onChange={handleJobTypeFilterChange} options={JOB_TYPE_OPTIONS} />
                </div>
                <div className="nfc-task-toolbar-actions">
                  {returnToFiles && <Link className="nfc-console-button nfc-console-button-secondary nfc-console-button-sm"
                    to={returnToFiles} state={{ restoreFileWorkspace: true }}>
                    <ConsoleIcon name="arrow-left" size={16} />返回文件空间
                  </Link>}
                  {showOrganizerResult && <OrganizerReportInventory />}
                  <TaskHistoryCleanupModal onCleaned={() => { changePage(1, pageSize); closeTaskDetail(); }} />
                  <details className="nfc-task-worker-details">
                    <summary><ConsoleIcon name="activity" size={15} />调度 Worker 状态</summary>
                    <WorkerStatusCard />
                  </details>
                </div>
              </TaskToolbarMore>
            </div>
          </ActionBar>
          <div className="nfc-task-history-summary">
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
              {isError ? '任务记录暂不可用' : loading ? '正在查询任务记录…' : <>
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
                  <th scope="col">结果</th>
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
              {rows.map(row => {
                const { task, selected } = row;
                return (
                  <article className={'nfc-task-mobile-card' + row.className} data-task-row={String(task.id)} key={task.id}>
                    <div className="nfc-mobile-record-heading">
                      {row.identity}
                      {row.status}
                    </div>
                    <div className="nfc-mobile-record-progress">
                      {row.progress}
                    </div>
                    {row.feedback}
                    <div className="nfc-mobile-record-actions">
                      {row.command}
                      <ConsoleButton size="sm" variant="ghost" aria-haspopup="dialog" aria-expanded={selected}
                        leadingIcon={<ConsoleIcon name="arrow-right" size={15} />}
                        onClick={event => openTaskDetail(task.id, event.currentTarget)}>查看详情</ConsoleButton>
                      {!keyword && getTaskDeleteAvailability(task).enabled && <TaskDeleteButton task={task} size="small" type="text" iconOnly
                        onSuccess={() => handleDeleted(task.id)} />}
                    </div>
                  </article>
                );
              })}
            </div>
          }
        />
        {pagination}
      </DataPanel>

      <TaskDetailDrawer
        taskId={selectedTaskId}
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
