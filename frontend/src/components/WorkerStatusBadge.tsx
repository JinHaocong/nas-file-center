import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';

import { TaskNotice, useConnection, useTaskIcon, type Notice } from './layout/TaskNotice';
import { useTaskTransfers } from './layout/useTaskTransfers';
import { providerLabel, statusLabel, transferName } from '../pages/CloudFiles/presentation';
import { runningSignal } from '../utils/taskSignal';
import { fileWorkspaceReturn } from './layout/navItems';
import { taskSourceLink } from './tasks/taskRecordLinks';
import { computeProgressPercentage } from './tasks/task_utils';
import { useConsoleToast } from './ui/ConsoleToast';
import { ConsoleButton } from './ui/ConsoleButton';
import { ConsoleIcon } from './ui/ConsoleIcon';
import { ConsoleSheet } from './ui/ConsoleSheet';
import { StatusBadge } from './ui/StatusBadge';
import { useWorkflowRunActivity } from './workflows/WorkflowRunActivity';

import type { CloudTransfer } from '../api/cloudFiles';
import { dashboardApi } from '../api/domain';
import { mediaOrganizerBatchApi, type MediaBatchPreview, type MediaBatchResult } from '../api/mediaOrganizerBatch';
import { getStructuredApiError } from '../api/errors';
import { tasksApi, type ActiveQueueTask } from '../api/tasks';

import { useAuth } from '../contexts/AuthContext';
import { usePaper } from '../contexts/PaperContext';
import { toConfirm, mergeOutcomes, organizerOutcome, taskOutcome, resultSignal, scanStage, transferPercent, type QueueOutcome } from '../utils/taskReceipts';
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
    {!scan && task.status === 'running' && task.progress.total > 0 && <progress className="nfc-paper-queue-progress"
      aria-label="当前任务进度" max={100}
      value={computeProgressPercentage(task.progress.current, task.progress.total, task.progress.percent) ?? undefined} />}
    {(active || Boolean(source)) && <Link className="nfc-console-button nfc-console-button-primary nfc-console-button-sm"
      to={href} state={returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined} onClick={onNavigate}>
      <ConsoleIcon name="arrow-right" size={14} />{label}
    </Link>}
  </li>;
}

interface QueueWatch { id: string; kind: 'preview' | 'batch'; submittedAt: number }

/** Reuse the editor's first-page query. Only poll here once the editor no longer observes it. */
function useOrganizerWatch(admin: boolean) {
  const client = useQueryClient();
  const { data: watch } = useQuery<QueueWatch | null>({ queryKey: ['organizerQueueWatch'], queryFn: skipToken });
  const active = admin && watch ? watch : null;
  const report = useQuery<MediaBatchPreview | MediaBatchResult>({
    queryKey: !active ? ['queueWatchIdle'] : active.kind === 'preview'
      ? ['mediaOrganizerPreview', active.id, 1, 25, 'all'] : ['mediaOrganizerBatch', active.id, 1, 25, 'all', undefined],
    queryFn: !active ? skipToken : () => active.kind === 'preview'
      ? mediaOrganizerBatchApi.getPreview(active.id, 1, 25, 'all') : mediaOrganizerBatchApi.getBatch(active.id, 1, 25),
    refetchInterval: query => !active ? false : query.state.error ? 6000 : 2000,
    refetchOnWindowFocus: false, retry: false,
  });
  const data = active && report.data?.job_id === active.id && report.dataUpdatedAt >= active.submittedAt ? report.data : null;
  const unavailable = report.isError && [401, 403, 404, 410].includes(getStructuredApiError(report.error).status ?? 0);
  const finished = data?.status === 'completed' || data?.status === 'failed' || data?.status === 'cancelled';
  useEffect(() => {
    if (!active || !(finished || unavailable)) return;
    client.setQueryData<QueueWatch | null>(['organizerQueueWatch'], current =>
      current?.id === active.id && current.kind === active.kind && current.submittedAt === active.submittedAt
        ? null : current);
  }, [active, client, finished, unavailable]);
  return { active, data: unavailable ? null : data, finished, reconnecting: report.isError && !unavailable };
}

/** Never infer success from a missing job, an incomplete scan or a cleaned-up report. */
async function confirmOutcome({ id, job_type }: ActiveQueueTask, admin: boolean) {
  if (job_type === 'media-organizer-preview' || job_type === 'media-organizer-batch') {
    const kind = job_type === 'media-organizer-preview' ? 'preview' : 'batch';
    const report = kind === 'preview' ? await mediaOrganizerBatchApi.getPreview(id, 1, 25, 'all')
      : await mediaOrganizerBatchApi.getBatch(id, 1, 25);
    if (report.job_id !== id || !['completed', 'failed', 'cancelled'].includes(report.status)) return;
    return organizerOutcome({ id, kind }, report);
  }
  const detail = await tasksApi.getTaskDetail(id);
  return detail.job_type === job_type ? taskOutcome(id, detail, admin) : undefined;
}

/** Only native provider progress represents transfer percentage. Its file cursor may include skips. */
function cloudNotice(task: CloudTransfer): Notice {
  const percent = task.status === 'running' ? transferPercent(task.progress) : null;
  const counts = task.completed_files != null && task.total_files != null && task.total_files > 0
    ? `已处理 ${task.completed_files.toLocaleString()} / ${task.total_files.toLocaleString()} 个文件` : null;
  return { id: task.id, transferId: task.id, mode: 'transfer', percent,
    title: transferName(task), detail: counts ?? `${providerLabel[task.provider]} · ${statusLabel[task.status]}`,
    meta: providerLabel[task.provider], href: '/cloud-files', label: '查看传输' };
}

/** Open the worker queue without leaving the user's current workspace. */
export function WorkerStatusBadge({ isMobile = false, blocked = false }: { isMobile?: boolean; blocked?: boolean }) {
  const { user } = useAuth();
  // An account or role change must synchronously discard even an expanded receipt and its actions.
  return <AccountQueue key={JSON.stringify([user?.id, user?.role])} isMobile={isMobile} blocked={blocked} />;
}

function AccountQueue({ isMobile, blocked }: { isMobile: boolean; blocked: boolean }) {
  const { user } = useAuth();
  const admin = user?.role === 'admin';
  const client = useQueryClient();
  const { alerts, setAlerts, setActivity, setDisconnected, celebrate } = usePaper();
  const watch = useOrganizerWatch(user?.role === 'admin');
  const [receipts, setReceipts] = useState<QueueOutcome[]>([]);
  const delivery = useRef<{ rows: QueueOutcome[]; idle: boolean }>();
  const receipt = receipts[0];
  const acknowledge = useCallback((id: string) => {
    setReceipts(current => current.filter(row => row.id !== id));
  }, []);
  const [hint, setHint] = useState(false);
  const [reading, setReading] = useState(false);
  const [following, setFollowing] = useState(false);
  const observed = useRef<ActiveQueueTask[]>([]);
  const tracked = useRef(new Set<string>());
  const activeOwner = useRef(0);
  const location = useLocation();
  const [openKey, setOpenKey] = useState<string>();
  const expanded = !blocked && openKey === location.key;
  const area = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const popupId = useId();
  const toast = useConsoleToast();
  const { online, listingFailed } = useConnection();
  const worker = useQuery({ queryKey: ['workerStatus'], queryFn: tasksApi.getWorkerStatus,
    refetchInterval: 30_000, staleTime: 5_000, retry: false });
  const activity = useWorkflowRunActivity();
  const workerOffline = worker.data?.status === 'offline' || activity?.runs.some(run => run.connection === 'worker-offline');
  const { data: summary, isError: summaryError } = useQuery({
    queryKey: ['dashboardSummary'], queryFn: () => dashboardApi.getSummary(), refetchInterval: 5000,
  });
  const queue = useQuery({
    queryKey: ['headerTaskQueue', user?.id, user?.role],
    queryFn: tasksApi.getActiveQueue,
    enabled: expanded || following || !!watch.active || !!summary?.queued_or_running_jobs,
    refetchInterval: 2000,
    retry: false,
  });

  useEffect(() => {
    setOpenKey(undefined);
    const open = () => { if (!blocked) { setOpenKey(location.key); setHint(false); } };
    window.addEventListener('nfc:show-queue', open);
    return () => window.removeEventListener('nfc:show-queue', open);
  }, [blocked, location.key]);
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

  const announce = useCallback((rows: QueueOutcome[], idle: boolean) => {
    if (!rows.length) return;
    delivery.current = { rows: [...(delivery.current?.rows ?? []), ...rows], idle };
    setHint(true);
    setReceipts(previous => mergeOutcomes(previous, rows));
  }, []);
  const invalidateTransfer = useCallback((id?: string) => {
    setReceipts(rows => rows.filter(row => !row.transferId || (id && id !== row.transferId)));
  }, []);
  const native = useTaskTransfers(admin ? String(user.id) : undefined, location.pathname === '/cloud-files', announce, invalidateTransfer);
  const nativeRunning = native.find(task => task.status === 'running');
  const activeJobs = (expanded || following || watch.active ? queue.data?.total : undefined) ?? summary?.queued_or_running_jobs;
  const items = queue.data?.items ?? [];
  const watched: ActiveQueueTask | undefined = watch.active && watch.data?.status === 'running' ? {
    id: watch.active.id, status: 'running' as const, directory: watch.data.selection,
    job_type: watch.active.kind === 'preview' ? 'media-organizer-preview' : 'media-organizer-batch',
    progress: { ...watch.data.progress, percent: null },
    scan_phase: 'scan_progress' in watch.data && watch.data.scan_progress ? watch.data.scan_progress.phase
      : items.find(item => item.id === watch.active?.id)?.scan_phase,
  } : undefined;
  const running = watched ?? (activeJobs ? items.find(task => task.status === 'running' &&
    !(watch.finished && task.id === watch.active?.id)) : undefined);
  const mode = !running && nativeRunning ? 'transfer' : runningSignal(running);
  const stage = running && scanStage(running);
  const busy = Boolean(native.length || activeJobs || running || (watch.active && !watch.finished && watch.data?.status !== 'paused'));
  const disconnected = !online || listingFailed || summaryError || worker.isError ||
    ((expanded || following || !!activeJobs) && queue.isError) || watch.reconnecting;
  const unavailable = disconnected || !!workerOffline;
  const retryRequested = useRef(false);
  useEffect(() => {
    if (!unavailable && retryRequested.current) {
      retryRequested.current = false;
      toast.success('连接已恢复');
    }
  }, [toast, unavailable]);
  const percent = running ? (running.job_type === 'media-organizer-preview' ? null :
    computeProgressPercentage(running.progress.current, running.progress.total, running.progress.percent))
    : transferPercent(nativeRunning?.progress);
  useEffect(() => { setActivity(mode); }, [mode, setActivity]);
  useEffect(() => { setDisconnected(unavailable); }, [unavailable, setDisconnected]);
  useEffect(() => () => { setActivity('idle'); setDisconnected(false); }, [setActivity, setDisconnected]);
  // Discard asynchronous responses after an account change, not on every queue poll.
  useEffect(() => {
    delivery.current = undefined;
    setReceipts([]);
    setHint(false);
    setFollowing(false);
    observed.current = [];
    tracked.current.clear();
    return () => { activeOwner.current++; };
  }, [user?.id, user?.role]);
  useEffect(() => {
    if (!delivery.current) return;
    const effect = resultSignal(receipts, delivery.current.rows, delivery.current.idle && !running && !nativeRunning);
    delivery.current = undefined;
    if (effect) celebrate(effect);
  }, [receipts, celebrate, running, nativeRunning]);
  useEffect(() => {
    if (!watch.active || !watch.data || !watch.finished) return;
    const id = watch.active.id;
    tracked.current.add(id);
    announce([organizerOutcome(watch.active, watch.data)], !running);
    void client.invalidateQueries({ queryKey: ['headerTaskQueue'] });
    void client.invalidateQueries({ queryKey: ['dashboardSummary'] });
    void client.invalidateQueries({ queryKey: ['tasksList'] });
  }, [announce, client, watch.active, watch.data, watch.finished, running]);

  useEffect(() => {
    const snapshot = queue.data;
    if (!snapshot || queue.isError || !user) return;
    setFollowing(snapshot.total > 0);
    const ended = toConfirm(observed.current, snapshot).filter(task =>
      task.id !== watch.active?.id && !tracked.current.has(task.id) &&
      (user.role === 'admin' || !task.job_type.startsWith('media-')));
    observed.current = snapshot.items;
    for (const id of tracked.current) {
      if (!snapshot.items.some(task => task.id === id)) tracked.current.delete(id);
    }
    if (!ended.length) return;
    const owner = activeOwner.current;
    // Confirm every disappearing row, limiting concurrent report requests on the NAS.
    async function resolve() {
      const results: QueueOutcome[] = [];
      for (let index = 0; index < ended.length && owner === activeOwner.current; index += 2) {
        const batch = await Promise.allSettled(ended.slice(index, index + 2).map(task => confirmOutcome(task, admin)));
        for (const item of batch) if (item.status === 'fulfilled' && item.value) results.push(item.value);
      }
      if (owner === activeOwner.current) announce(results, !observed.current.some(job => job.status === 'running'));
    }
    void resolve();
  }, [queue.data, queue.isError, user?.id, user?.role, watch.active?.id, announce, admin]);
  const [hidden, setHidden] = useState<string>();
  const liveId = running?.id ?? nativeRunning?.id;
  const noticeKey = unavailable ? 'offline' : receipt?.attention ? `issue-${receipt.id}` : liveId ? `running-${liveId}` : receipt?.id;
  useEffect(() => { setHidden(undefined); }, [noticeKey]);
  useEffect(() => { if (!receipt) setHint(false); }, [receipt]);
  useEffect(() => {
    if (!hint || reading || unavailable || !receipt) return;
    let timer: number | undefined;
    function schedule() {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => setHint(false), receipt?.attention ? 14_000 : 4600);
    }
    schedule();
    document.addEventListener('visibilitychange', schedule);
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', schedule); };
  }, [hint, reading, receipt, unavailable]);
  useEffect(() => {
    if (!receipt?.attention || receipt.transferId) return;
    const [path, query] = receipt.href.split('?');
    const current = new URLSearchParams(location.search);
    const matches = [...new URLSearchParams(query)].every(([key, value]) => current.get(key) === value);
    if (location.pathname === path && matches) acknowledge(receipt.id);
  }, [receipt, location.pathname, location.search, acknowledge]);
  const signal = unavailable ? 'offline' : receipt?.attention ? 'conflict' : mode !== 'idle' ? mode
    : hint && receipt ? 'success' : 'idle';
  useTaskIcon(signal, percent);
  const notice: Notice | null = unavailable ? {
    mode: 'offline', title: disconnected ? '连接暂时中断' : 'Worker 离线',
    detail: !online ? '请检查设备网络，恢复后将自动重新连接。' : listingFailed ? '当前目录读取失败，请检查存储连接。'
      : disconnected ? '暂时无法同步任务状态。' : '后台任务需要等待 Worker 恢复。',
    meta: '任务动态', label: '重新连接', href: '',
  } : receipt && (receipt.attention || (!liveId && alerts === 'all')) ? {
    ...receipt, mode: receipt.attention ? 'conflict' : 'success', meta: `任务 #${receipt.id}`,
  } : running && mode !== 'idle' && alerts === 'all' ? {
    id: running.id, mode, percent, stage, title: running.directory?.split('/').filter(Boolean).at(-1) || taskTypeLabel(running.job_type),
    detail: running.job_type === 'media-organizer-preview' ? `已扫描 ${running.progress.current.toLocaleString()} 个单元`
      : running.job_type === 'cloud-copy' ? `正在复制 · ${running.progress.current.toLocaleString()}${running.progress.total > 0 ? ` / ${running.progress.total.toLocaleString()}` : ''} 个文件`
      : `${taskTypeLabel(running.job_type)} · ${running.progress.current.toLocaleString()}${running.progress.total > 0 ? ` / ${running.progress.total.toLocaleString()}` : ''} 项`,
    meta: `任务 #${running.id}`, label: mode === 'scan' ? '任务记录' : '查看进度',
    href: '/tasks?' + new URLSearchParams({ task: running.id, ...(mode === 'scan' && { view: 'logs' }) }),
  } : nativeRunning && alerts === 'all' ? cloudNotice(nativeRunning) : null;
  const extra: Notice[] = notice && notice.mode !== 'offline' ? receipts.filter(row => row.id !== notice.id)
    .map(row => ({ ...row, mode: row.attention ? 'conflict' : 'success', meta: `任务 #${row.id}` })) : [];
  if (notice && notice.mode !== 'offline' && activeJobs) {
    for (const item of items) {
      if (item.id === running?.id && notice.mode !== 'conflict') continue;
      if (receipts.some(row => row.id === item.id)) continue;
      extra.push({ id: item.id, mode: runningSignal(item) === 'transfer' ? 'transfer' : 'scan',
        title: taskTypeLabel(item.job_type), detail: item.status === 'running' ? '进行中' : item.status === 'queued' ? '等待中' : '正在取消',
        meta: `任务 #${item.id}`, href: '/tasks?' + new URLSearchParams({ task: item.id }), label: '查看任务' });
    }
  }
  if (notice && notice.mode !== 'offline') {
    for (const task of native) {
      if (task.id !== notice.id && !receipts.some(row => row.id === task.id)) extra.push(cloudNotice(task));
    }
  }
  const notify = !expanded && !blocked && alerts !== 'off' && notice &&
    hidden !== noticeKey;
  function dismissNotice() {
    setReading(false);
    setHint(false);
    setHidden(noticeKey);
  }
  async function reconnect() {
    retryRequested.current = true;
    if (!online) return;
    await Promise.all(['dashboardSummary', 'workerStatus', 'headerTaskQueue', 'mediaOrganizerPreview', 'mediaOrganizerBatch', 'filesystem']
      .map(key => client.refetchQueries({ type: 'active', queryKey: key === 'filesystem' ? [key, 'workspace'] : [key] })));
  }
  const returnToFiles = location.pathname === '/dashboard' ? location.pathname + location.search : fileWorkspaceReturn(location.state);
  const indicator = workerOffline || disconnected || receipt?.attention ? 'is-warning' : activeJobs === undefined ? 'is-loading' : busy ? 'is-processing' : 'is-idle';
  const title = workerOffline ? '等待 Worker 上线' : disconnected ? '暂时无法同步队列状态'
    : !busy && receipt?.attention ? `${receipt.title} · ${receipt.detail}` : activeJobs === undefined
    ? summaryError ? '无法获取队列状态' : '正在读取任务队列' : activeJobs
      ? `当前任务队列有 ${activeJobs} 个正在运行或等待中的任务` : '当前任务队列没有排队或正在执行的任务';

  /** Close the panel from its button and return to the header control. */
  function closePopover() {
    setOpenKey(undefined);
    trigger.current?.focus({ preventScroll: true });
  }

  const routeState = (transferId?: string) => transferId || returnToFiles
    ? { ...(returnToFiles && { fileWorkspaceReturn: returnToFiles }), ...(transferId && { cloudTransferId: transferId }) } : undefined;
  const outcome = receipts.map(receipt => <div key={receipt.id} className="nfc-paper-outcome" data-attention={receipt.attention || undefined}>
    <strong><ConsoleIcon name={receipt.attention ? 'info' : 'check-circle'} size={17} />{receipt.title}</strong>
    <p>{receipt.detail}</p>
    <Link to={receipt.href} state={routeState(receipt.transferId)}
      onClick={() => { setOpenKey(undefined); acknowledge(receipt.id); }}>{receipt.label} <ConsoleIcon name="arrow-right" size={14} /></Link>
  </div>);
  const content = <>
    {outcome}
    {unavailable && <div className="nfc-worker-queue-feedback" role="status">
      <span>{disconnected ? '暂时无法同步状态' : '等待 Worker 上线'}</span>
      <ConsoleButton size="sm" variant="ghost" onClick={() => void reconnect()}>重新连接</ConsoleButton>
    </div>}
    {watch.reconnecting && <p role="status" className="nfc-worker-queue-message">正在重新读取整理进度，请稍后再试。</p>}
    {queue.isError && <div className="nfc-worker-queue-feedback" role="status">
      <span>{items.length ? '队列正在重新连接，显示上次读取结果' : '暂时无法读取任务队列'}</span>
      <ConsoleButton size="sm" variant="ghost" onClick={() => void queue.refetch()}>重试</ConsoleButton>
    </div>}
    {busy && <button type="button" className="nfc-paper-queue-alerts" role="switch" aria-checked={alerts === 'issues'}
      onClick={() => {
        // If the user opts in while the queue is open, restore the current task on close.
        if (alerts === 'issues') setHidden(undefined);
        setAlerts(alerts === 'issues' ? 'all' : 'issues');
      }}>
      <ConsoleIcon name="bell" size={15} />只在需要处理时提醒我<span /></button>}
    {items.length > 0 || native.length > 0 ? <ul className="nfc-worker-queue-list">
      {items.map(task => <QueueTask key={task.id} task={task} admin={user?.role === 'admin'} returnToFiles={returnToFiles}
        onNavigate={() => setOpenKey(undefined)} />)}
      {native.map(task => <li className="nfc-worker-queue-item" key={task.id}>
        <div className="nfc-worker-queue-item-head"><strong>{transferName(task)}</strong><span>{statusLabel[task.status]}</span></div>
        <p>{providerLabel[task.provider]}{transferPercent(task.progress) != null ? ` · ${transferPercent(task.progress)}%` : ''}</p>
        <Link to="/cloud-files" state={routeState(task.id)} onClick={() => setOpenKey(undefined)}>查看传输</Link>
      </li>)}
    </ul> : !queue.isError && <p className="nfc-worker-queue-message" role="status">
      {queue.isPending ? '正在读取任务队列…' : watch.active ? '正在同步整理任务…' : '当前没有进行中或排队的任务'}
    </p>}
    {queue.data && <footer className="nfc-worker-queue-foot">
      <Link to="/tasks" state={returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined}
        className="nfc-console-button nfc-console-button-ghost nfc-console-button-sm" onClick={() => setOpenKey(undefined)}>
        查看任务中心 <ConsoleIcon name="arrow-right" size={13} />
      </Link>
    </footer>}
  </>;

  return <div className="nfc-worker-queue" ref={area}>
    <button type="button" ref={trigger} className={`nfc-header-status-badge nfc-worker-queue-trigger ${indicator}`}
      data-state={signal}
      data-attention={receipt?.attention && alerts !== 'off' || undefined}
      aria-expanded={expanded} aria-controls={expanded && !isMobile ? popupId : undefined}
      aria-haspopup={isMobile ? 'dialog' : undefined} title={title}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        if (!expanded) dismissNotice();
        setOpenKey(expanded ? undefined : location.key);
      }}>
      {signal === 'conflict' ? <ConsoleIcon name="info" size={15} /> : liveId && percent != null && !unavailable ? <svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r="7.4" stroke="currentColor" opacity=".16" strokeWidth="2.2" fill="none" />
        <circle cx="10" cy="10" r="7.4" stroke="currentColor" pathLength="100" strokeDasharray={`${percent} 100`}
          strokeLinecap="round" strokeWidth="2.2" fill="none" transform="rotate(-90 10 10)" />
      </svg> : busy && !workerOffline && !disconnected ? <span className="nfc-paper-queue-signal" aria-hidden="true"><i /><i /><i /><i /><i /></span>
        : <ConsoleIcon name={workerOffline ? 'clock' : disconnected ? 'wifi-off' : receipt?.attention ? 'info' : activeJobs === 0 ? 'check-circle' : 'activity'} size={14} />}
      {workerOffline ? <span>Worker 离线</span> : disconnected ? <span>连接中断</span> : receipt?.attention ? <span>待核对 {receipts.filter(row => row.attention).length}</span> : liveId ? <span>
        {!running || running.job_type === 'cloud-copy' ? '传输' : mode === 'transfer' ? '处理中' : stage === 2 ? '写入中' : stage === 0 ? '准备中' : '扫描中'}{percent === null ? '' : ` ${percent}%`}
      </span> : signal === 'success' ? <span>已完成</span> : native.length ? <span>传输队列 {native.length}</span> : activeJobs === undefined
        ? <span>队列状态未知</span> : activeJobs > 0 ? <span>队列 {activeJobs}</span> : busy ? <span>运行中</span> : <span>队列空闲</span>}
    </button>
    {notify && notice && <TaskNotice notice={notice} extra={extra} autoFold={!hint && (notice.mode === 'conflict' || notice.mode === 'success')}
      acknowledge={acknowledge} returnToFiles={returnToFiles}
      reading={setReading} dismiss={dismissNotice} reconnect={reconnect} />}
    {isMobile ? <ConsoleSheet mobileDetents open={expanded} onClose={() => setOpenKey(undefined)} title="任务队列"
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
