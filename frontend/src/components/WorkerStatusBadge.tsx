import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';

import { fileWorkspaceReturn } from './layout/navItems';
import { taskSourceLink } from './tasks/taskRecordLinks';
import { ConsoleButton } from './ui/ConsoleButton';
import { ConsoleIcon } from './ui/ConsoleIcon';
import { ConsoleSheet } from './ui/ConsoleSheet';
import { StatusBadge } from './ui/StatusBadge';
import { useWorkflowRunActivity } from './workflows/WorkflowRunActivity';

import { dashboardApi } from '../api/domain';
import { tasksApi, type ActiveQueueTask } from '../api/tasks';

import { useAuth } from '../contexts/AuthContext';
import { taskTypeLabel } from '../utils/taskTypeLabel';

const scanPhaseLabels = {
  preparing: '准备扫描',
  attachments: '检查可回收附带文件',
  semantic: '扫描非 Luolcy',
  luolcy: '扫描 Luolcy',
  writing: '写入预览报告',
} satisfies Record<NonNullable<ActiveQueueTask['scan_phase']>, string>;

/** Summarize real scan counters when no final total is available. */
function QueueProgress({ task }: { task: ActiveQueueTask }) {
  const { current, total } = task.progress;
  if (task.status !== 'running') return null;
  if (task.job_type === 'media-organizer-preview') {
    return <p className="nfc-worker-queue-progress"><ConsoleIcon name="file-search" size={14} />
      <span>{(task.scan_phase && scanPhaseLabels[task.scan_phase]) || '正在扫描目录'} · 已扫描 <strong>{current.toLocaleString()}</strong> 个单元</span>
    </p>;
  }
  if (total <= 0 && current <= 0) return null;
  return <p className="nfc-worker-queue-progress"><ConsoleIcon name="activity" size={14} />
    <span>已处理 {current.toLocaleString()}{total > 0 ? ` / ${total.toLocaleString()}` : ''} 项</span>
  </p>;
}

/** Resume the correct organizer run while keeping the original file-space route available. */
function QueueTask({ task, admin, returnToFiles, onNavigate }: {
  task: ActiveQueueTask;
  admin: boolean;
  returnToFiles?: string;
  onNavigate: () => void;
}) {
  const scan = task.job_type === 'media-organizer-preview';
  const active = task.status !== 'queued';
  const source = admin ? taskSourceLink({ ...task, payload: {} }) : null;
  const href = source?.href ?? '/tasks?' + new URLSearchParams({ task: task.id });
  const label = scan && source ? '继续查看扫描' : source ? '查看整理进度' : '查看任务';
  return <li className="nfc-worker-queue-item" data-active={active || undefined}>
    <div className="nfc-worker-queue-item-head">
      <strong>{scan ? '智能媒体整理' : taskTypeLabel(task.job_type)}</strong>
      <StatusBadge status={task.status} />
    </div>
    {task.directory && <code title={task.directory}>{task.directory}</code>}
    <QueueProgress task={task} />
    {(active || Boolean(source)) && <Link className="nfc-console-button nfc-console-button-primary nfc-console-button-sm"
      to={href} state={returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined} onClick={onNavigate}>
      <ConsoleIcon name="arrow-right" size={14} />{label}
    </Link>}
  </li>;
}

/** Open the worker queue without leaving the user's current workspace. */
export function WorkerStatusBadge({ isMobile = false, blocked = false }: { isMobile?: boolean; blocked?: boolean }) {
  const { user } = useAuth();
  const location = useLocation();
  const [openKey, setOpenKey] = useState<string>();
  const expanded = !blocked && openKey === location.key;
  const area = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const popupId = useId();
  const workerOffline = useWorkflowRunActivity()?.runs.some(run => run.connection === 'worker-offline');
  const { data: summary, isError: summaryError } = useQuery({
    queryKey: ['dashboardSummary'], queryFn: () => dashboardApi.getSummary(), refetchInterval: 5000,
  });
  const queue = useQuery({
    queryKey: ['headerTaskQueue', user?.id, user?.role],
    queryFn: tasksApi.getActiveQueue,
    enabled: expanded,
    refetchInterval: expanded ? 2000 : false,
    retry: false,
  });

  useEffect(() => { setOpenKey(undefined); }, [blocked, location.key]);
  useEffect(() => {
    if (!expanded || isMobile) return;
    closeButton.current?.focus({ preventScroll: true });
    /** Dismiss when moving to another control, keeping the destination's original focus. */
    function closeOutside(event: Event) {
      if (event.target instanceof Node && !area.current?.contains(event.target)) setOpenKey(undefined);
    }
    /** Let Escape close the popover before any document-level shortcut acts. */
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setOpenKey(undefined);
      trigger.current?.focus({ preventScroll: true });
    }
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [expanded, isMobile]);

  const activeJobs = (expanded ? queue.data?.total : undefined) ?? summary?.queued_or_running_jobs;
  const returnToFiles = location.pathname === '/dashboard' ? location.pathname + location.search : fileWorkspaceReturn(location.state);
  const indicator = workerOffline ? 'is-warning' : activeJobs === undefined ? 'is-loading' : activeJobs ? 'is-processing' : 'is-idle';
  const title = workerOffline ? '任务已排队，等待 Worker 上线' : activeJobs === undefined
    ? summaryError ? '无法获取队列状态' : '正在读取任务队列' : activeJobs
      ? `当前任务队列有 ${activeJobs} 个正在运行或等待中的任务` : '当前任务队列没有排队或正在执行的任务';
  const items = queue.data?.items ?? [];

  /** Close the panel from its button and return to the header control. */
  function closePopover() {
    setOpenKey(undefined);
    trigger.current?.focus({ preventScroll: true });
  }

  const content = <>
    {queue.isError && <div className="nfc-worker-queue-feedback" role="status">
      <span>{items.length ? '队列正在重新连接，显示上次读取结果' : '暂时无法读取任务队列'}</span>
      <ConsoleButton size="sm" variant="ghost" onClick={() => void queue.refetch()}>重试</ConsoleButton>
    </div>}
    {items.length > 0 ? <ul className="nfc-worker-queue-list">
      {items.map(task => <QueueTask key={task.id} task={task} admin={user?.role === 'admin'} returnToFiles={returnToFiles}
        onNavigate={() => setOpenKey(undefined)} />)}
    </ul> : !queue.isError && <p className="nfc-worker-queue-message" role="status">
      {queue.isPending ? '正在读取任务队列…' : '当前没有进行中或排队的任务'}
    </p>}
    {queue.data && (!items.length || queue.data.total > items.length) && <footer className="nfc-worker-queue-foot">
      <Link to="/tasks" state={returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined}
        className="nfc-console-button nfc-console-button-ghost nfc-console-button-sm" onClick={() => setOpenKey(undefined)}>
        查看任务中心 <ConsoleIcon name="arrow-right" size={13} />
      </Link>
    </footer>}
  </>;

  return <div className="nfc-worker-queue" ref={area}>
    <button type="button" ref={trigger} className={`nfc-header-status-badge nfc-worker-queue-trigger ${indicator}`}
      aria-expanded={expanded} aria-controls={expanded && !isMobile ? popupId : undefined}
      aria-haspopup={isMobile ? 'dialog' : undefined} title={title}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        setOpenKey(expanded ? undefined : location.key);
      }}>
      <ConsoleIcon name={workerOffline ? 'clock' : activeJobs === 0 ? 'check-circle' : 'activity'} size={14} />
      {workerOffline ? <span>Worker 离线</span> : activeJobs === undefined
        ? <span>队列状态未知</span> : activeJobs > 0 ? <span>队列 {activeJobs}</span> : <span>队列空闲</span>}
    </button>
    {isMobile ? <ConsoleSheet open={expanded} onClose={() => setOpenKey(undefined)} title="任务队列"
      leadingIcon={<ConsoleIcon name="activity" size={16} />} className="nfc-worker-queue-sheet"
      returnFocusFallback={() => trigger.current}>{content}</ConsoleSheet> : expanded && (
      <section className="nfc-worker-queue-popover" id={popupId} aria-label="任务队列">
        <header className="nfc-worker-queue-head">
          <span><ConsoleIcon name="activity" size={16} /><strong>任务队列</strong></span>
          <button type="button" ref={closeButton} className="nfc-worker-queue-close" aria-label="关闭任务队列" onClick={closePopover}>
            <ConsoleIcon name="x" size={15} />
          </button>
        </header>
        <div className="nfc-worker-queue-body">{content}</div>
      </section>
    )}
  </div>;
}
