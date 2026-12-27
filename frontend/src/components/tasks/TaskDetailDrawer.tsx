import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import dayjs from 'dayjs';

import { TaskProgress } from './TaskProgress';
import { TaskLogTable } from './TaskLogTable';
import { TaskActionBar } from './TaskActionBar';
import { TaskDeleteButton } from './TaskDeleteButton';
import { canKeepTaskSnapshot, TaskConnectionNotice, useTaskConnection } from './TaskConnectionNotice';
import { MediaPackageRecoveryPanel } from './MediaPackageRecoveryPanel';
import { TaskRecyclePanel } from '../recycle/TaskRecyclePanel';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { ConsoleOverflowActions } from '../ui/ConsoleOverflowActions';
import { CodePath } from '../ui/CodePath';
import { ConsoleSheet } from '../ui/ConsoleSheet';
import { StatusBadge } from '../ui/StatusBadge';

import { tasksApi } from '../../api/tasks';
import { useResponsive } from '../../hooks/useResponsive';
import { formatDateTime, formatElapsed } from '../../utils/format';
import { readTaskRecycle, taskRecycleBlocked, taskRecycleReview } from '../../utils/recycleState';
import { sanitizeContext } from '../../utils/sanitize';
import { sqliteIdText } from '../../utils/sqliteId';
import { taskTypeLabel } from '../../utils/taskTypeLabel';
import { taskSourceLink } from './taskRecordLinks';
import { getTaskDeleteAvailability } from './task_cleanup';
import { getReportedTaskSpeed, taskClockLabel, TASK_STATUS_CONFIG } from './task_utils';
import type { TaskDetail, TaskId } from '../../types/task';

const LONG_ERROR_THRESHOLD = 240;
const ERROR_PREVIEW_CHARS = 160;

interface Props {
  taskId: TaskId | null;
  open: boolean;
  logsOnly?: boolean;
  onOpenLogs?: (taskId: TaskId, trigger: HTMLButtonElement) => void;
  listActionPending?: boolean;
  onClose: () => void;
  onViewTask?: (taskId: TaskId) => void;
  returnToFiles?: string;
  returnFocusFallback?: () => HTMLElement | null;
}

const ContextDetails: React.FC<{
  title: string;
  data: Record<string, unknown> | null | undefined;
  emptyLabel: string;
}> = ({ title, data, emptyLabel }) => (
  data && Object.keys(data).length > 0 ? (
    <details className="nfc-v2-task-context">
      <summary>{title}</summary>
      <pre className="nfc-code-block" tabIndex={0} aria-label={title}>
        {JSON.stringify(sanitizeContext(data), null, 2)}
      </pre>
    </details>
  ) : (
    <div className="nfc-v2-task-context nfc-reading-empty-context">
      <strong>{title}</strong><span className="nfc-v2-task-muted">{emptyLabel}</span>
    </div>
  )
);

/** Keep the one-second clock local to the running task's progress and duration. */
function TaskRunOverview({ task, open, snapshotAt }: { task: TaskDetail; open: boolean; snapshotAt?: number }) {
  const running = task.status === 'running' || task.status === 'cancel_requested';
  const live = open && running && snapshotAt === undefined && Boolean(task.started_at) && !task.finished_at;
  const [currentTime, setCurrentTime] = useState(dayjs);
  useEffect(() => {
    if (!live) return;
    setCurrentTime(dayjs());
    const timer = setInterval(() => setCurrentTime(dayjs()), 1000);
    return () => clearInterval(timer);
  }, [live]);

  const now = snapshotAt === undefined ? currentTime : dayjs(snapshotAt);
  const elapsed = task.finished_at || running ? formatElapsed(task.started_at, task.finished_at, now) : null;
  return (
    <section className="nfc-overlay-section nfc-v2-task-overview">
      <header className="nfc-overlay-section-header">
        <h3>执行进度</h3>
        {elapsed && elapsed !== '-' && (
          <div className="nfc-v2-task-run-duration"><span>耗时</span><strong>{elapsed}</strong></div>
        )}
      </header>
      <TaskProgress progress={task.progress} status={task.status} reportedSpeed={getReportedTaskSpeed(task)}
        startedAt={task.started_at} now={now} summarized />
    </section>
  );
}

/** Scroll only the drawer's content and put the log region in the keyboard reading order. */
function revealTaskLogs(target: HTMLElement | null) {
  const sheetBody = target?.closest<HTMLElement>('.nfc-v2-sheet-body');
  if (!target || !sheetBody) return;
  target.focus({ preventScroll: true });
  const top = sheetBody.scrollTop + target.getBoundingClientRect().top - sheetBody.getBoundingClientRect().top - 12;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  sheetBody.scrollTo({ top, behavior: reducedMotion ? 'instant' : 'smooth' });
}

/** Show the organizer receipt fields supplied by the completed task. */
function MobileOrganizerReceipt({ task, directory, snapshotInterrupted, onDeleted, onConfirmOpenChange }: {
  task: TaskDetail;
  directory?: string;
  snapshotInterrupted: boolean;
  onDeleted: () => void;
  onConfirmOpenChange: (open: boolean) => void;
}) {
  const current = task.progress?.current ?? 0;
  const total = task.progress?.total ?? 0;
  return <section className="nfc-task-mobile-receipt">
    <div className="nfc-task-receipt-identity">
      <span className="nfc-task-receipt-icon"><ConsoleIcon name="workflow" size={16} /></span>
      <strong>{taskTypeLabel(task.job_type)}</strong>
      <StatusBadge status={task.status} />
    </div>
    {directory && <CodePath value={directory} />}
    <dl className="nfc-task-receipt-facts">
      <div><dt>处理结果</dt><dd>{total > 0 ? `${current.toLocaleString()} / ${total.toLocaleString()} 项`
        : current > 0 ? `${current.toLocaleString()} 项` : '—'}</dd></div>
      <div><dt>完成时间</dt><dd>{task.finished_at
        ? <time dateTime={task.finished_at} title={formatDateTime(task.finished_at)}>{taskClockLabel(task.finished_at)}</time>
        : '—'}</dd></div>
    </dl>
    {getTaskDeleteAvailability(task).enabled &&
      <TaskDeleteButton key={task.id} task={task} size="small" onSuccess={onDeleted} record
        disabled={snapshotInterrupted} onConfirmOpenChange={onConfirmOpenChange} />}
  </section>;
}

/** Read task details, with a compact receipt for completed mobile organizer jobs. */
export const TaskDetailDrawer: React.FC<Props> = ({ taskId, open, logsOnly, onOpenLogs, listActionPending, onClose, onViewTask, returnFocusFallback, returnToFiles }) => {
  const { isMobile } = useResponsive();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [openedRecycleReview, setOpenedRecycleReview] = useState<string | null>(null);
  const logs = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const lastTaskId = useRef<TaskId | null>(null);
  const lastLogsOnly = useRef(false);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    const transitioning = wasOpen.current && open && lastTaskId.current === taskId;
    wasOpen.current = open;
    if (taskId === null) return;
    // The log reader and inspector share a Radix sheet. Restore focus on in-place transitions too.
    if (transitioning && lastLogsOnly.current !== Boolean(logsOnly)) {
      if (logsOnly) content.current?.closest<HTMLElement>('.nfc-paper-log-sheet')?.focus({ preventScroll: true });
      else {
        const details = logs.current?.closest('details');
        if (details) details.open = true;
        logs.current?.querySelector<HTMLButtonElement>('.nfc-paper-log-launch')?.focus();
      }
    }
    lastTaskId.current = taskId;
    lastLogsOnly.current = Boolean(logsOnly);
  }, [taskId, logsOnly, open]);
  // Keep the last details visible during the exit without continuing to poll.
  const visibleTaskId = taskId ?? lastTaskId.current;
  const { data, dataUpdatedAt, isLoading, isError, isRefetchError, error, refetch, fetchStatus } = useQuery({
    queryKey: ['taskDetail', visibleTaskId === null ? null : String(visibleTaskId)],
    queryFn: () => (visibleTaskId ? tasksApi.getTaskDetail(visibleTaskId) : Promise.reject('No ID')),
    enabled: Boolean(taskId && open),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      const isActive = status === 'queued' || status === 'running' || status === 'cancel_requested' ||
        (status === 'paused' && (logsOnly || taskRecycleBlocked(readTaskRecycle(query.state.data?.checkpoint))));
      return isActive ? 3000 : false;
    },
  });
  const failed = isError && !(data && isRefetchError && canKeepTaskSnapshot(error));
  const connection = useTaskConnection(open && taskId !== null ? String(taskId) : null,
    !failed ? dataUpdatedAt : 0, open && Boolean(data) && !failed && (isRefetchError || fetchStatus === 'paused'), refetch);
  const snapshotInterrupted = connection.state === 'reconnecting';
  // The route carries the exact ID even when an older response represents it as a JSON number.
  const snapshot = failed ? undefined : data;
  const task = snapshot && visibleTaskId !== null ? { ...snapshot, id: visibleTaskId } : snapshot;
  const recycle = readTaskRecycle(task?.checkpoint);
  const recycleBlocked = taskRecycleBlocked(recycle);
  const recycleReview = task?.status === 'paused' ? taskRecycleReview(recycle) : null;
  const recycleReviewToken = recycleReview?.token;
  const reviewingRecycle = Boolean(open && recycleReviewToken && recycleReviewToken === openedRecycleReview);
  const stagedRecycles = recycle?.staged_recycle_count ?? recycle?.renamed_directory_count ?? 0;
  const checkpoint = Object.fromEntries(Object.entries(task?.checkpoint ?? {}).filter(([key]) => key !== 'recycle'));
  useLayoutEffect(() => {
    if (!open) return;
    content.current?.closest<HTMLElement>('.nfc-v2-sheet-body')?.scrollTo({ top: 0, behavior: 'instant' });
  }, [open, task?.id]);
  useLayoutEffect(() => {
    setOpenedRecycleReview(null);
  }, [open, task?.id, recycleReviewToken, recycleReview?.action, recycleReview?.path]);

  const sourceLink = task && taskSourceLink(task);
  const originalTaskId = sqliteIdText(task?.retry_of);
  const cloudCopy = task?.job_type === 'cloud-copy' ? task : undefined;
  const remoteDirectory = cloudCopy?.payload?.remote_root;
  const importedDirectory = cloudCopy?.payload?.local_root;
  const pendingDirectory = cloudCopy?.payload?.staging_path;
  const organizerDirectory = task && ['media-organizer-preview', 'media-organizer-batch',
    'album-organizer-preview', 'album-organizer-batch'].includes(task.job_type)
    ? task.payload?.selection : undefined;
  const taskPath = importedDirectory ?? organizerDirectory;
  const canOrganizeCopy = cloudCopy?.status === 'completed' && typeof importedDirectory === 'string';
  const organizerResult = task?.status === 'completed' && task.job_type === 'media-organizer-batch' ? sourceLink : null;
  const mobileReceipt = isMobile && Boolean(organizerResult);
  useLayoutEffect(() => {
    if (!open || !mobileReceipt) setConfirmOpen(false);
  }, [open, mobileReceipt, task?.id]);
  const relatedSourceLink = organizerResult ? null : sourceLink;
  const hasRelatedActions = relatedSourceLink || (mobileReceipt && returnToFiles) || canOrganizeCopy ||
    recycleReviewToken || (originalTaskId && onViewTask);
  const DetailSections = mobileReceipt ? 'details' : 'div';
  const overview = task && <TaskRunOverview key={task.id} task={task}
    open={open} snapshotAt={snapshotInterrupted ? dataUpdatedAt : undefined} />;
  const taskFeedback = <>
    {isLoading && <div className="nfc-overlay-loading" role="status">正在加载任务详情…</div>}
    <TaskConnectionNotice state={connection.state} updatedAt={dataUpdatedAt} detail
      retrying={connection.retrying} onRetry={connection.retry}
      returnFocus={() => content.current?.closest('.nfc-task-detail-drawer, .nfc-paper-log-sheet')
        ?.querySelector<HTMLButtonElement>('button[aria-label="关闭详情抽屉"]') ?? null} />
    {failed && (
      <div className="nfc-v2-task-inline-alert" role="alert">
        <strong>加载任务详情失败</strong>
        <p>{error instanceof Error ? error.message : '网络请求异常'}</p>
        <ConsoleButton size="sm" onClick={connection.retry} loading={connection.retrying}>重试</ConsoleButton>
      </div>
    )}
  </>;

  if (taskId === null ? lastLogsOnly.current : logsOnly) return <ConsoleSheet open={open} onClose={onClose} title="实时日志"
    className="nfc-paper-log-sheet" focusSheetOnOpen returnFocusFallback={returnFocusFallback}
    description={task ? `${taskTypeLabel(task.job_type)} / #${task.id}` : `任务 #${visibleTaskId}`}
    titleAside={task && <span className="nfc-paper-log-status" data-status={task.status}>
      {TASK_STATUS_CONFIG[task.status]?.label ?? task.status}</span>}>
    {taskFeedback}
    {task && <div className="nfc-paper-log-view" ref={content}>
      <TaskLogTable key={task.id} taskId={task.id} status={task.status} timeline />
    </div>}
  </ConsoleSheet>;

  return (
    <ConsoleSheet open={open} onClose={onClose}
      title="任务详情"
      returnFocusFallback={returnFocusFallback}
      description={task && !mobileReceipt ? taskTypeLabel(task.job_type) : undefined}
      className={'nfc-task-detail-drawer nfc-reading-sheet' + (returnToFiles ? ' nfc-task-workspace-return' : '') +
        (mobileReceipt ? ' nfc-task-mobile-receipt-sheet' : '')}
      mobileDetents={mobileReceipt}
      covered={mobileReceipt && confirmOpen || reviewingRecycle}
      focusSheetOnOpen={isMobile}
      footer={<>
        {returnToFiles && !mobileReceipt ? <Link className="nfc-console-button nfc-console-button-secondary"
          to={returnToFiles} state={{ restoreFileWorkspace: true }}>
          <ConsoleIcon name="arrow-left" size={16} />返回文件空间
        </Link> : <ConsoleButton onClick={onClose}>关闭</ConsoleButton>}
        {task && !mobileReceipt && <ConsoleButton variant={organizerResult ? 'secondary' : 'primary'}
          leadingIcon={<ConsoleIcon name="file-text" size={16} />}
          onClick={() => revealTaskLogs(logs.current)}>查看任务日志</ConsoleButton>}
        {organizerResult && <Link className="nfc-console-button nfc-console-button-primary" to={organizerResult.href}
          state={returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined}>
          <ConsoleIcon name="arrow-right" size={16} />查看整理结果
        </Link>}
        {hasRelatedActions && <ConsoleOverflowActions key={task?.id}>{close => <>
          {recycleReviewToken && <ConsoleButton variant="ghost" disabled={snapshotInterrupted} onClick={() => {
            close(true);
            setOpenedRecycleReview(recycleReviewToken);
          }}>{recycleReview?.action === 'recover_staging' ? '核对暂存位置' : '核对回收结果'}</ConsoleButton>}
          {relatedSourceLink && <Link className="nfc-console-button nfc-console-button-ghost" to={relatedSourceLink.href}
            state={returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined}
            onClick={() => close()}>{relatedSourceLink.label}</Link>}
          {canOrganizeCopy && <Link className="nfc-console-button nfc-console-button-ghost"
            to={'/batch?' + new URLSearchParams({ operation: 'media-organize', directory: importedDirectory })}
            onClick={() => close()}>预览整理</Link>}
          {originalTaskId && onViewTask && <ConsoleButton variant="ghost" onClick={() => {
            close(true);
            onViewTask(originalTaskId);
          }}>原任务 #{originalTaskId}</ConsoleButton>}
          {mobileReceipt && returnToFiles && <Link className="nfc-console-button nfc-console-button-ghost"
            to={returnToFiles} state={{ restoreFileWorkspace: true }} onClick={() => close()}>返回文件空间</Link>}
        </>}</ConsoleOverflowActions>}
      </>}
      titleAside={mobileReceipt ? null : task ? (
        <><span className="nfc-v2-task-id">#{task.id}</span><StatusBadge status={task.status} /></>
      ) : visibleTaskId ? <span className="nfc-v2-task-id">#{visibleTaskId}</span> : null}
    >
      {taskFeedback}
      {task && (
        <div ref={content}>
          {mobileReceipt && <MobileOrganizerReceipt task={task}
            snapshotInterrupted={snapshotInterrupted}
            directory={typeof organizerDirectory === 'string' ? organizerDirectory : undefined} onDeleted={onClose}
            onConfirmOpenChange={setConfirmOpen} />}
          <DetailSections key={task.id} className={mobileReceipt ? 'nfc-task-receipt-details' : undefined}>
            {mobileReceipt && <summary>执行详情与日志</summary>}
            <div className="nfc-overlay-stack nfc-v2-task-inspector">
          {(task.error || task.error_code) && (
            <div className="nfc-v2-task-inline-alert nfc-overlay-alert" role="alert">
              <strong>{task.error_code ? '错误 [' + task.error_code + ']' : '任务执行失败 / 异常'}</strong>
              {task.error && (task.error.length > LONG_ERROR_THRESHOLD ? (
                <>
                  <p className="nfc-prewrap-error nfc-v2-task-error-preview">
                    {task.error.slice(0, ERROR_PREVIEW_CHARS)}…
                  </p>
                  <details className="nfc-v2-task-error-details">
                    <summary>
                      <span className="nfc-v2-task-error-expand">展开完整错误信息</span>
                      <span className="nfc-v2-task-error-collapse">收起完整错误信息</span>
                    </summary>
                    <p className="nfc-prewrap-error">{task.error}</p>
                  </details>
                </>
              ) : <p className="nfc-prewrap-error">{task.error}</p>)}
            </div>
          )}

          {recycle ? <div className="nfc-recycle-run">
            <TaskRecyclePanel key={task.id} taskId={task.id} taskStatus={task.status}
              state={recycle} disabled={snapshotInterrupted || Boolean(listActionPending)}
              reviewOpen={reviewingRecycle} onReviewOpenChange={next => { if (!next) setOpenedRecycleReview(null); }} />
            {overview}
          </div> : overview}

          <section className="nfc-overlay-section nfc-v2-task-commands">
            <header className="nfc-overlay-section-header">
              <div><h3>任务操作</h3></div>
            </header>
            {!recycleBlocked && <TaskActionBar key={task.id} task={task} onViewTask={onViewTask}
              listActionPending={listActionPending || snapshotInterrupted} />}
            <div className="nfc-task-evidence-links">
              {originalTaskId && !onViewTask && <span>原任务 #{originalTaskId}</span>}
              {!mobileReceipt && getTaskDeleteAvailability(task).enabled &&
                !(task.job_type === 'media_package-package-execute' && task.status === 'failed') && (
                  <TaskDeleteButton key={task.id} task={task} size="small" type="default"
                    danger disabled={snapshotInterrupted} onSuccess={onClose} />
                )}
            </div>
          </section>

          {!mobileReceipt && typeof taskPath === 'string' && taskPath && (
            <section className="nfc-overlay-section">
              <header className="nfc-overlay-section-header"><h3>任务路径</h3></header>
              <dl className="nfc-v2-task-facts nfc-v2-task-paths">
                {typeof remoteDirectory === 'string' && remoteDirectory && (
                  <div className="is-wide"><dt>云端来源</dt><dd><CodePath value={remoteDirectory} /></dd></div>
                )}
                <div className="is-wide"><dt>{cloudCopy ? 'NAS 目标目录' : '整理目录'}</dt>
                  <dd><CodePath value={taskPath} /></dd>
                </div>
                {cloudCopy && cloudCopy.status !== 'completed' && typeof pendingDirectory === 'string' && pendingDirectory && (
                  <div className="is-wide"><dt>暂存路径</dt><dd><CodePath value={pendingDirectory} /></dd></div>
                )}
              </dl>
            </section>
          )}

          <section className="nfc-overlay-section">
            <header className="nfc-overlay-section-header">
              <div><h3>运行时间</h3></div>
            </header>
            <dl className="nfc-v2-task-facts">
              <div><dt>创建</dt><dd>{formatDateTime(task.created_at)}</dd></div>
              <div><dt>开始</dt><dd>{formatDateTime(task.started_at)}</dd></div>
              <div><dt>结束</dt><dd>{formatDateTime(task.finished_at)}</dd></div>
              <div><dt>最近心跳</dt><dd>{formatDateTime(task.heartbeat_at)}</dd></div>
            </dl>
          </section>

          {!snapshotInterrupted && task.job_type === 'media_package-package-execute' &&
            typeof task.id === 'number' &&
            task.status === 'failed' &&
            task.error_code === 'EXECUTION_ERROR' &&
            (task.error === 'Package directory changed before publish' ||
              task.error?.startsWith('[Errno 95] Plain directory rename no-clobber semantics are not positively proven: ')) && (
              <MediaPackageRecoveryPanel key={task.id} failedJobId={task.id}
                onViewTask={onViewTask} />
            )}

          <section className="nfc-overlay-section">
            <header className="nfc-overlay-section-header">
              <div><h3>执行上下文</h3></div>
            </header>
            <div className="nfc-v2-task-context-stack">
              <ContextDetails title="断点恢复快照" data={checkpoint} emptyLabel="无断点数据" />
              <ContextDetails title="任务参数状态" data={task.payload} emptyLabel="无参数状态数据" />
              {stagedRecycles > 0 && <details className="nfc-v2-task-context">
                <summary>极空间回收站恢复说明</summary>
                <p>回收站中可能显示临时名称。恢复后，可按来源计划操作日志中的执行前路径改回原名。</p>
              </details>}
            </div>
          </section>

          <section ref={logs} tabIndex={-1} aria-label="任务日志" className="nfc-overlay-section nfc-overlay-section-flush nfc-task-log-target">
            <TaskLogTable key={task.id} taskId={task.id} status={task.status}
              onOpenLogs={onOpenLogs && (trigger => onOpenLogs(task.id, trigger))} />
          </section>
            </div>
          </DetailSections>
        </div>
      )}
    </ConsoleSheet>
  );
};
