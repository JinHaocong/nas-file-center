import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { ConsoleSheet } from '../../components/ui/ConsoleSheet';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { useWorkflowRunActivity, WorkflowRunActivityProvider, type WorkflowRunReceipt } from '../../components/workflows/WorkflowRunActivity';
import { WorkflowRunReceiptBody, WorkflowRunReceiptFooter, WorkflowRunReceiptIcon } from '../../components/workflows/WorkflowRunReceipt';
import { MediaOrganizerResultReport } from '../Batch/MediaOrganizerBatchReports';

import { getStructuredApiError } from '../../api/errors';
import { filesystemApi, type DirectoryRecentTask } from '../../api/filesystem';
import { mediaOrganizerBatchApi, type MediaBatchResult, type MediaBatchResultFilter } from '../../api/mediaOrganizerBatch';

import dayjs from 'dayjs';

type WorkflowTask = Extract<DirectoryRecentTask, { kind: 'workflow-quick-run' }>;

interface ReceiptProps {
  open: boolean;
  onClose: () => void;
  returnFocusFallback: () => HTMLElement | null;
}

/** Poll accepted executions while they can still advance. */
function activeTask(status?: DirectoryRecentTask['status']) {
  return status === 'queued' || status === 'running' || status === 'paused' || status === 'cancel_requested';
}

/** Register only the receipt opened in the workspace with its local progress provider. */
function WorkflowReceipt({ task, open, onClose, returnFocusFallback }: ReceiptProps & { task: WorkflowTask }) {
  const { remember } = useWorkflowRunActivity()!;
  const [receipt] = useState<WorkflowRunReceipt>(() => ({
    jobId: task.job_id, directory: task.directory, workflowName: task.name, revision: task.revision, preview: null,
  }));
  useEffect(() => {
    if (open) remember(receipt);
  }, [open, receipt, remember]);

  return <ConsoleSheet open={open} onClose={onClose} title="执行回执" mobileDetents
    leadingIcon={<WorkflowRunReceiptIcon />} description="本次目录与执行结果"
    className="nfc-workflow-quick-run nfc-workflow-run-receipt" returnFocusFallback={returnFocusFallback}
    footer={<WorkflowRunReceiptFooter receipt={receipt} onClose={onClose} />}>
    <WorkflowRunReceiptBody receipt={receipt} />
  </ConsoleSheet>;
}

/** Read the existing paginated organizer report inside the directory's receipt. */
function OrganizerReceipt({ account, id, open, onClose, returnFocusFallback }: ReceiptProps & { account: string; id: string }) {
  const [view, setView] = useState<{ filter: MediaBatchResultFilter; page: number; size: number }>({
    filter: 'all', page: 1, size: 25,
  });
  const [snapshot, setSnapshot] = useState<{ account: string; report: MediaBatchResult }>();
  const query = useQuery({
    queryKey: ['directoryOrganizerReceipt', account, id, view.filter, view.page, view.size],
    queryFn: () => mediaOrganizerBatchApi.getBatch(id, view.page, view.size, view.filter),
    enabled: open, retry: false,
    placeholderData: (previous, request) =>
      request?.queryKey[1] === account && request.queryKey[2] === id ? previous : undefined,
    refetchInterval: current => activeTask(current.state.data?.status) ? 2500 : false,
  });
  const freshReport = query.isPlaceholderData ? undefined : query.data;
  useEffect(() => {
    if (freshReport) setSnapshot({ account, report: freshReport });
  }, [account, freshReport]);
  const loadError = query.isError ? getStructuredApiError(query.error) : undefined;
  const unavailable = loadError && (loadError.status === 401 || loadError.status === 403 || loadError.status === 404);
  const report = unavailable ? undefined : query.data ??
    (snapshot?.account === account && snapshot.report.job_id === id ? snapshot.report : undefined);
  const loading = <p className="nfc-overlay-loading" role="status">正在读取执行回执…</p>;

  return <ConsoleSheet open={open} onClose={onClose} title="执行回执" mobileDetents
    leadingIcon={<WorkflowRunReceiptIcon />} description="媒体整理"
    className="nfc-v2-batch nfc-file-organizer-receipt" returnFocusFallback={returnFocusFallback}
    footer={<ConsoleButton onClick={onClose}>关闭回执</ConsoleButton>}>
    {query.isError && !report ? <div className="nfc-overlay-alert" role="alert">
      <p>暂时无法读取执行回执。</p><ConsoleButton size="sm" onClick={() => { void query.refetch(); }}>重新读取</ConsoleButton>
    </div> : report ? <MediaOrganizerResultReport report={report} resultFilter={view.filter}
        page={view.page} pageSize={view.size}
        pending={query.isPlaceholderData || (query.isFetching && (!query.data || !!loadError))}
        loadError={loadError?.message} onRetry={() => void query.refetch()}
        onResultFilter={(filter, page = 1) => setView(current => ({ ...current, filter, page }))}>
        {report.filtered_total > 0 && <ConsolePagination page={view.page} pageSize={view.size}
          total={!query.isPlaceholderData && !loadError ? report.filtered_total : 0} pageSizes={[25, 50, 100]}
          onChange={(page, size) => setView(current => ({ ...current, page, size }))} />}
      </MediaOrganizerResultReport> : loading}
  </ConsoleSheet>;
}

/** Scope the cache to the signed-in account and the exact inspected path. */
export function directoryRecentTaskKey(account: string, path?: string) {
  const scope = ['filesystem', 'directory-recent-task', account] as const;
  return path === undefined ? scope : [...scope, path] as const;
}

/** Keep the directory inspector mounted while its latest execution is read in a sheet. */
export function DirectoryRecentTaskCard({ path, account, fallbackFocus }: {
  path: string; account: string; fallbackFocus: () => HTMLElement | null;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const [selected, setSelected] = useState<DirectoryRecentTask>();
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: directoryRecentTaskKey(account, path), queryFn: () => filesystemApi.directoryRecentTask(path), retry: false,
    refetchInterval: current => activeTask(current.state.data?.task?.status) ? 3500 : false,
  });
  const task = query.data?.task;
  const time = task && dayjs(task.created_at);

  /** Refresh the card after a receipt has been inspected and restore its original context. */
  function closeReceipt() {
    setOpen(false);
    void query.refetch();
  }

  const receiptProps = { open, onClose: closeReceipt, returnFocusFallback: () => opener.current ?? fallbackFocus() };
  return <>
    {task && time && <section className="nfc-file-recent-task" aria-label="最近任务">
      <header><strong>最近任务</strong><time dateTime={task.created_at} title={time.format('YYYY-MM-DD HH:mm:ss')}>
        {time.format(time.isSame(dayjs(), 'day') ? '[今天] HH:mm' : 'MM-DD HH:mm')}
      </time></header>
      <button ref={opener} type="button" className="nfc-file-recent-task-trigger" aria-haspopup="dialog"
        aria-label={`查看${task.name}回执`} onClick={event => {
          event.currentTarget.focus({ preventScroll: true });
          setSelected(task);
          setOpen(true);
        }}>
        <span className="nfc-file-recent-task-icon"><ConsoleIcon name="workflow" size={15} /></span>
        <span className="nfc-file-recent-task-label"><strong title={task.name}>{task.name}</strong>
          <small>查看执行回执 <ConsoleIcon name="arrow-right" size={11} /></small></span>
        <span className="nfc-file-recent-task-status"><StatusBadge status={task.status} />
          {task.pending_count != null && task.pending_count > 0 && <small>{task.pending_count.toLocaleString()} 项待处理</small>}
        </span>
      </button>
    </section>}
    {selected?.kind === 'workflow-quick-run' && <WorkflowRunActivityProvider key={selected.job_id} account={account} enabled={open}>
      <WorkflowReceipt task={selected} {...receiptProps} />
    </WorkflowRunActivityProvider>}
    {selected?.kind === 'media-organizer-batch' && <OrganizerReceipt key={selected.job_id} account={account} id={selected.job_id} {...receiptProps} />}
  </>;
}
