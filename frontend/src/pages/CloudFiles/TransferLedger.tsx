import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleConfirmDialog } from '../../components/ui/ConsoleConfirmDialog';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ProgressMotionTrack } from '../../components/ui/ProgressMotionTrack';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { TransferSpeedChart } from './TransferSpeedChart';
import { ParallelLedger } from './ParallelLedger';

import { cloudFilesApi, type CloudFileProvider, type CloudFilesConfiguration, type CloudTransfer,
  type CloudTransferFile, type CloudTransfers } from '../../api/cloudFiles';
import { getStructuredApiError } from '../../api/errors';

import { formatDateTime } from '../../utils/format';
import { describeCloudFile, displayBytes, displaySpeed, estimateOpenListSpeed, isLiveTransfer, latestTransferSnapshot, isPikWaiting,
  nativeTransferPage, providerLabel, statusLabel, transferName, verificationPage } from './presentation';
import { observePikSpeed, type SpeedSample, observeTransferDetailSpeed, observeTransferSpeeds, transferPollMs, type TransferSpeedHistory } from './transferSpeedHistory';

export const cloudTransfersKey = ['cloud-files', 'transfers'] as const;
const discoveryInterval = 10_000;
const filePageSize = 30;
const emptyTransfers: CloudTransfer[] = [];

export interface PendingAction {
  waiting?: boolean;
  kind: 'cancel' | 'delete';
  id: string;
}

export interface RecentTransfer {
  receipt: CloudTransfer;
  expires: number;
}

export interface LedgerProps {
  showParallel?: boolean;
  configuration: CloudFilesConfiguration;
  openId: string | null;
  onOpen: (id: string | null) => void;
  focusRequest: { id: string | null } | null;
  activity: ReturnType<typeof useCloudTransferList>;
  taskDetail: ReturnType<typeof useCloudTransferDetail>;
  onInteract: () => void;
  onCollapse: () => void;
  onDismissReceipt: (id: string) => void;
  onRetry?: (transfer: CloudTransfer) => void;
  retryingId?: string;
  retryError?: { id: string; message: string };
}

/** Keep the last OpenList observation in memory for the currently expanded task only. */
function useObservedTransfer(transfer: CloudTransfer | undefined, observedAt: number, failed: boolean): CloudTransfer | undefined {
  const previous = useRef<{ transfer: CloudTransfer; at: number } | null>(null);
  const [estimate, setEstimate] = useState<{ base: CloudTransfer; at: number; value: CloudTransfer } | null>(null);
  useEffect(() => {
    if (failed || !transfer || transfer.provider !== 'openlist') {
      previous.current = null;
      return;
    }
    const older = previous.current;
    if (older?.at === observedAt && older.transfer.id === transfer.id) return;
    previous.current = { transfer, at: observedAt };
    if (older && older.transfer.id === transfer.id) {
      setEstimate({ base: transfer, at: observedAt, value: estimateOpenListSpeed(older.transfer, transfer, observedAt - older.at) });
    }
  }, [observedAt, transfer, failed]);
  return estimate && estimate.base === transfer && estimate.at === observedAt ? estimate.value : transfer;
}

/** Ignore unavailable or invalid percentages instead of inventing a denominator. */
function displayPercent(value: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? Math.round(value) : null;
}

/** Render actual progress and keep unknown progress explicit. */
function TransferProgress({ value, label }: { value: number | null; label: string }) {
  return value === null
    ? <span className="nfc-cloud-files-muted">进度待确认</span>
    : <div className="nfc-cloud-transfer-progress">
      <ProgressMotionTrack value={value}>
        <progress className="nfc-v2-native-progress" max={100} value={value} aria-label={label} />
      </ProgressMotionTrack>
    </div>;
}

/** Keep the filename and its parent readable when a transfer spans several levels. */
function TransferFileRow({ file, pikpak }: { file: CloudTransferFile; pikpak: boolean }) {
  const slash = file.name.lastIndexOf('/');
  const name = file.name.slice(slash + 1);
  const percent = displayPercent(file.progress);
  const normal = file.status === 'running' || file.status === 'completed';
  const skipped = pikpak && file.skipped;
  return <li>
    <div className="nfc-cloud-transfer-file-heading">
      <div className="nfc-cloud-transfer-file-name">
        <ConsoleIcon name={describeCloudFile(name).icon} size={14} />
        <div>
          <strong>{name}</strong>
          {slash > 0 && <small>{file.name.slice(0, slash)}</small>}
        </div>
      </div>
      {skipped ? <StatusBadge status="skipped" label="已跳过" />
        : normal && percent !== null ? <span className="nfc-cloud-file-percent">{percent}%</span>
        : <StatusBadge status={file.status} label={pikpak && file.status === 'cancelled' ? '未复制' : statusLabel[file.status]} />}
    </div>
    {!skipped && (!pikpak || percent !== null) && <TransferProgress value={percent} label={file.name + '复制进度'} />}
    {pikpak && file.error && <small className="nfc-cloud-files-error">{file.error}</small>}
    <div className="nfc-cloud-transfer-file-metrics">
      <span>{skipped ? 'NAS 已有同名文件' : displayBytes(file.bytes) + ' / ' + displayBytes(file.total_bytes)}</span>
      {file.speed !== null && <span className="nfc-cloud-transfer-file-speed">{displaySpeed(file.speed, file.speed_estimated)}</span>}
    </div>
  </li>;
}

/** Native task output remains available under its original service and task ids. */
function TransferDetails({ transfer, configuration, histories, speeds }: {
  transfer: CloudTransfer; configuration: CloudFilesConfiguration; histories: TransferSpeedHistory; speeds: TransferSpeedHistory;
}) {
  const [page, setPage] = useState(1);
  const [skippedPage, setSkippedPage] = useState(1);
  const webUrl = nativeTransferPage(transfer.provider, configuration[transfer.provider]?.web_url);
  const pikpak = transfer.provider === 'pikpak';
  const preparing = pikpak && transfer.status === 'queued' && !isPikWaiting(transfer);
  const skipped = transfer.skipped_names ?? [];
  const statistics = transfer.completion_statistics;
  const runningFiles = transfer.files.filter(file => file.status === 'running').length;
  const detailHistory = speeds.get(transfer.id);
  const detailSamples = detailHistory?.provider === transfer.provider ? detailHistory.samples : undefined;
  return <div className="nfc-cloud-transfer-details">
    {transfer.status === 'running' && <TransferSpeedChart taskId={transfer.id} histories={histories} detailSamples={detailSamples} />}
    {preparing && <div className="pp-preparing" role="status">
      <ConsoleIcon name="cloud" size={15} />
      <div><strong>正在获取下载链接</strong><span>已接收任务，请勿重复提交。</span></div>
    </div>}
    {statistics && <p className="nfc-cloud-files-muted">
      {pikpak ? '已复制' : 'rclone 分组统计确认已传完'} {statistics.files.toLocaleString()} 个文件（{displayBytes(statistics.bytes)}）。
      {transfer.files.length < statistics.files && `当前保留 ${transfer.files.length.toLocaleString()} 条文件明细。`}
    </p>}
    {pikpak && skipped.length > 0 && <details className="nfc-cloud-transfer-metadata">
      <summary>已跳过 {skipped.length} 个已有文件</summary>
      <ul className="nfc-cloud-transfer-files">
        {skipped.slice(0, skippedPage * filePageSize).map(name => <li key={name}><CodePath value={name} /></li>)}
      </ul>
      {skipped.length > skippedPage * filePageSize &&
        <ConsoleButton variant="ghost" size="sm" onClick={() => setSkippedPage(count => count + 1)}>
          显示更多跳过项（{skippedPage * filePageSize} / {skipped.length}）
        </ConsoleButton>}
    </details>}
    {transfer.files.length === 0
      ? !preparing && !isPikWaiting(transfer) && <p className="nfc-cloud-files-muted">服务暂未提供单文件进度。</p>
      : <>
        <header className="nfc-cloud-files-measure-header"><h3 className="nfc-cloud-files-measure-title">逐文件进度</h3>
          {runningFiles > 0 && <small>{runningFiles} 个文件复制中</small>}</header>
        <ul className="nfc-cloud-transfer-files" aria-label="逐文件进度">
          {transfer.files.slice(0, page * filePageSize).map((file, index) =>
            <TransferFileRow key={file.name + '/' + index} file={file} pikpak={pikpak} />)}
        </ul>
        {transfer.files.length > page * filePageSize &&
          <ConsoleButton variant="ghost" size="sm" onClick={() => setPage(count => count + 1)}>
            显示更多文件（{page * filePageSize} / {transfer.files.length}）
          </ConsoleButton>}
      </>}
    <details className="nfc-cloud-transfer-metadata">
      <summary>传输信息</summary>
      <dl className="nfc-cloud-transfer-fields">
        <div><dt>NAS 目标</dt><dd><CodePath value={transfer.destination} /></dd></div>
        <div><dt>{pikpak ? '任务编号' : '原生任务编号'}</dt><dd>{transfer.native_ids.length ? transfer.native_ids.join('、') : '—'}</dd></div>
        <div><dt>创建时间</dt><dd>{formatDateTime(transfer.created_at)}</dd></div>
      </dl>
    </details>
    {(webUrl || (transfer.status === 'completed' && transfer.verification)) && (
      <div className="nfc-cloud-transfer-links">
        {webUrl && <a target="_blank" rel="noopener noreferrer" href={webUrl}>
          打开 {providerLabel[transfer.provider]} 传输页 <ConsoleIcon name="arrow-right" size={13} />
        </a>}
        {transfer.status === 'completed' && transfer.verification &&
          <Link to={verificationPage(transfer.verification)}>下载完整性校验</Link>}
      </div>
    )}
  </div>;
}

/** Keep discovery and provider observations active while the transfer pane is folded. */
export function useCloudTransferList(enabled: boolean, recent: RecentTransfer[]) {
  const [pikSamples, setPikSamples] = useState<SpeedSample[]>([]);
  const [histories, setHistories] = useState<TransferSpeedHistory>(() => new Map());
  const previous = useRef<{ at: number; rows: Map<string, CloudTransfer> } | null>(null);
  const list = useQuery({
    queryKey: cloudTransfersKey, retry: false,
    queryFn: async ({ signal }) => {
      // Sample on a provider response. Receipt insertion and other local cache writes are not measurements.
      try {
        const response = await cloudFilesApi.list();
        if (signal.aborted) return response;
        const at = Date.now();
        const prior = previous.current;
        const items = response.items.map(task => {
          const older = prior?.rows.get(task.id);
          return older && prior && task.provider === 'openlist'
            ? estimateOpenListSpeed(older, task, at - prior.at) : task;
        });
        previous.current = { at, rows: new Map(response.items.filter(item => item.provider === 'openlist' &&
          item.status === 'running').map(item => [item.id, item])) };
        const snapshot = { ...response, items };
        setPikSamples(history => observePikSpeed(history, snapshot, at));
        setHistories(history => observeTransferSpeeds(history, snapshot, at));
        return snapshot;
      } catch (error) {
        if (signal.aborted) throw error;
        const at = Date.now();
        previous.current = null;
        setHistories(history => observeTransferSpeeds(history, null, at));
          setPikSamples(history => observePikSpeed(history, null, at));
        throw error;
      }
    },
    refetchInterval: query => recent.some(item => item.expires > Date.now()) ||
      query.state.data?.items.some(transfer => isLiveTransfer(transfer.status))
      ? transferPollMs : enabled ? discoveryInterval : false,
  });
  const liveTransfers = list.data?.items ?? emptyTransfers;
  const listedIds = new Set(liveTransfers.map(transfer => transfer.id));
  const waiting = recent.filter(item => item.expires > Date.now() && !listedIds.has(item.receipt.id));
  const transfers = [...waiting.map(item => item.receipt), ...liveTransfers];
  return { list, waiting, transfers, histories, pikSamples };
}

/** Share the expanded task response with the receipt, and record successful network observations only. */
export function useCloudTransferDetail(taskId: string | null, summary?: CloudTransfer) {
  const [speeds, setSpeeds] = useState<TransferSpeedHistory>(() => new Map());
  const detail = useQuery({
    queryKey: [...cloudTransfersKey, taskId],
    queryFn: async ({ signal }) => {
      const task = await cloudFilesApi.detail(taskId!);
      if (!signal.aborted && task.id === taskId) {
        const at = Date.now();
        setSpeeds(history => observeTransferDetailSpeed(history, task, at));
      }
      return task;
    },
    enabled: taskId !== null, retry: false,
    refetchInterval: query => isLiveTransfer(query.state.data?.status ?? summary?.status) ? transferPollMs : false,
  });
  const observed = useObservedTransfer(detail.data, detail.dataUpdatedAt, detail.isError);
  return { detail, observed: observed?.id === taskId ? observed : undefined, speeds };
}

/** Show live transfer details and guard mutations against stale permissions. */
export function TransferLedger(props: LedgerProps) {
  const { configuration, openId, onOpen, focusRequest, activity, taskDetail, onInteract,
    onCollapse, onDismissReceipt, onRetry, retryingId, retryError, showParallel } = props;
  const [allSources, selectAll] = useState(false);
  useEffect(() => {
    if (focusRequest?.id?.startsWith('pikpak.')) selectAll(false);
  }, [focusRequest]);
  const client = useQueryClient();
  const idPrefix = useId();
  const [action, setAction] = useState<PendingAction | null>(null);
  const [error, setError] = useState('');
  const [visibleCount, setVisibleCount] = useState(filePageSize);
  const [refreshing, setRefreshing] = useState(false);
  const inFlight = useRef(false);
  const pane = useRef<HTMLElement>(null);
  const scrollRegion = useRef<HTMLDivElement>(null);
  const { list, waiting, transfers } = activity;
  const { detail, observed, speeds } = taskDetail;
  const openSummary = transfers.find(transfer => transfer.id === openId);
  const openSummaryAt = list.data?.items.some(transfer => transfer.id === openId) ? list.dataUpdatedAt : 0;
  const visible = transfers.slice(0, visibleCount);
  if (openSummary && !visible.includes(openSummary)) visible.push(openSummary);
  useLayoutEffect(() => {
    const region = scrollRegion.current;
    if (!region || !focusRequest) return;
    if (window.matchMedia('(max-width: 860px)').matches) pane.current?.scrollIntoView({ block: 'start' });
    const row = focusRequest.id && region.querySelector<HTMLElement>(`[data-transfer-id="${CSS.escape(focusRequest.id)}"]`);
    if (row) {
      const bounds = row.getBoundingClientRect();
      const viewport = region.getBoundingClientRect();
      if (bounds.top < viewport.top || bounds.bottom > viewport.bottom) region.scrollTop += bounds.top - viewport.top;
      row.focus({ preventScroll: true });
    } else {
      region.focus({ preventScroll: true });
    }
  }, [focusRequest]);
  // A partial provider outage can omit the expanded row while its own detail request still has data.
  if (!openSummary && observed && observed.id === openId && list.data?.errors?.[observed.provider]) visible.push(observed);
  const awaitingNative = waiting.some(item => item.receipt.id === openId) &&
    detail.isError && getStructuredApiError(detail.error).status === 404;
  const actionSummary = transfers.find(item => item.id === action?.id);
  const actionDetail = detail.data?.id === action?.id ? detail.data : undefined;
  const actionTransfer = actionSummary
    ? latestTransferSnapshot(actionSummary, actionDetail, list.dataUpdatedAt, detail.dataUpdatedAt) : actionDetail;
  const changedQueue = Boolean(action?.waiting && actionTransfer && !isPikWaiting(actionTransfer));
  const canAct = action?.kind === 'cancel'
    ? !changedQueue && actionTransfer?.can_cancel === true : actionTransfer?.can_delete === true;
  const mutate = useMutation({
    mutationFn: async (item: PendingAction) => {
      if (item.kind === 'cancel') {
        const receipt = item.waiting ? await cloudFilesApi.cancel(item.id, true) : await cloudFilesApi.cancel(item.id);
        client.setQueryData([...cloudTransfersKey, item.id], receipt);
        client.setQueryData<CloudTransfers>(cloudTransfersKey, old => old && { ...old,
          items: old.items.map(transfer => transfer.id === item.id ? receipt : transfer),
        });
        return;
      }
      await cloudFilesApi.remove(item.id);
      client.removeQueries({ queryKey: [...cloudTransfersKey, item.id], exact: true });
      client.setQueryData<CloudTransfers>(cloudTransfersKey, old => old && { ...old,
        items: old.items.filter(transfer => transfer.id !== item.id),
      });
      onDismissReceipt(item.id);
      if (openId === item.id) onOpen(null);
    },
  });

  /** Apply one confirmed action and reconcile with the provider-backed transfer list. */
  async function confirmAction() {
    if (!action || !canAct || inFlight.current) return;
    inFlight.current = true;
    setError('');
    try {
      await mutate.mutateAsync(action);
      setAction(null);
    } catch (failure) {
      setError(getStructuredApiError(failure).message || '无法修改任务状态，请重试。');
    } finally {
      inFlight.current = false;
      void client.invalidateQueries({ queryKey: cloudTransfersKey });
    }
  }

  /** Show a busy indicator for the refresh button's own request, independent of polling. */
  async function refreshTransfers() {
    setRefreshing(true);
    try {
      await client.invalidateQueries({ queryKey: cloudTransfersKey });
    } finally {
      setRefreshing(false);
    }
  }

  const liveCount = transfers.filter(transfer => isLiveTransfer(transfer.status)).length;
  const cancelling = action?.kind === 'cancel';
  const providerErrors = Object.entries(list.data?.errors || {}) as [CloudFileProvider, string][];
  const parallel = showParallel ? list.data?.pikpak : undefined;
  const showPik = parallel && !allSources && (!openId || openId.startsWith('pikpak.'));
  const alternate = transfers.some(item => item.provider !== 'pikpak') ||
    providerErrors.some(([provider]) => provider !== 'pikpak');
  const ask = (next: PendingAction) => { setError(''); setAction(next); };
  const name = actionTransfer ? transferName(actionTransfer) : '此任务';
  const queueCancel = cancelling && action?.waiting;
  const confirmation = <ConsoleConfirmDialog open={action !== null}
    onOpenChange={visible => { if (!visible) setAction(null); }}
    title={queueCancel ? '取消排队？' : cancelling ? '取消复制任务' : '删除传输记录'}
    description={<>
      <p>{changedQueue ? '排队状态已变化。请关闭窗口，重新核对任务。' :
        queueCancel ? '「' + name + '」还未开始下载。移出队列后，其他任务将继续。' :
        cancelling ? '向原服务提交停止请求，保留已写入 NAS 的文件。' : '清除这条传输记录，保留已复制的 NAS 文件。'}</p>
      {error && <p className="nfc-cloud-files-error" role="alert">{error}</p>}
    </>}
    cancelText={queueCancel && !changedQueue ? '保留排队' : undefined}
    confirmText={queueCancel ? '移出队列' : cancelling ? '停止传输' : '删除记录'} busy={mutate.isPending} disabled={!canAct}
    onConfirm={() => { void confirmAction(); }} />;

  if (showPik && parallel) return <>
    <ParallelLedger {...props} state={parallel} acting={mutate.isPending} requestAction={ask}
      allSources={alternate ? () => { onOpen(null); selectAll(true); } : undefined}/>
    {confirmation}
  </>;
  return <section ref={pane} id="nfc-cloud-files-transfers" className="nfc-cloud-files-ledger" aria-labelledby="nfc-cloud-transfer-title"
    onFocusCapture={onInteract}>
    <header className="nfc-cloud-ledger-header">
      <div className="nfc-cloud-ledger-title">
        <ConsoleIcon name="activity" size={16} />
        <h2 id="nfc-cloud-transfer-title">传输任务</h2>
      </div>
      <div className="nfc-cloud-ledger-controls">
        {parallel && <ConsoleButton size="sm" variant="ghost" onClick={() => { onOpen(null); selectAll(false); }}>PikPak 下载</ConsoleButton>}
        {liveCount > 0 && <span className="nfc-cloud-ledger-count">{liveCount} 个进行中</span>}
        <ConsoleButton size="sm" variant="ghost" disabled={list.isFetching} loading={refreshing} aria-label="刷新传输任务"
          leadingIcon={<ConsoleIcon name="refresh" size={16} />}
          onClick={() => { void refreshTransfers(); }} />
        <ConsoleButton size="sm" variant="ghost" aria-label="折叠传输任务" onClick={onCollapse}
          leadingIcon={<ConsoleIcon name="x" size={16} />} />
      </div>
    </header>
    <div ref={scrollRegion} className="nfc-cloud-transfer-scroll" role="region" aria-label="传输任务列表" tabIndex={0}>
      {list.isPending && <p className="nfc-cloud-files-muted nfc-cloud-ledger-message" role="status">正在读取传输任务…</p>}
      {list.isError && <p className="nfc-cloud-files-error nfc-cloud-ledger-message" role="alert">无法刷新传输任务，请重试。</p>}
      {providerErrors.map(([provider, message]) => (
        <p key={provider} className="nfc-cloud-files-muted nfc-cloud-ledger-message" role="status">{providerLabel[provider]} · {message}</p>
      ))}
      {list.isSuccess && transfers.length === 0 && <p className="nfc-cloud-ledger-empty">
        <ConsoleIcon name="activity" size={17} />
        <span>{providerErrors.length ? '暂无可读取的任务' : '暂无传输任务'}</span>
      </p>}
      <ul className="nfc-cloud-transfer-list" aria-label="传输任务记录">
        {visible.map(transfer => {
          const expanded = transfer.id === openId;
          const snapshot = expanded && !detail.isError
            ? latestTransferSnapshot(transfer, observed, openSummaryAt, detail.dataUpdatedAt) : transfer;
          // PikPak list responses intentionally omit files; a newer summary must not erase the expanded row.
          const updated = expanded && snapshot.provider === 'pikpak' && observed?.id === snapshot.id &&
            observed.status === snapshot.status && !snapshot.files.length ? { ...snapshot, files: observed.files } : snapshot;
          const speedExpanded = expanded && updated.status === 'running';
          const pikpak = updated.provider === 'pikpak';
          const preparing = pikpak && updated.status === 'queued' && !isPikWaiting(updated);
          const title = transferName(updated);
          const detailId = idPrefix + '-' + transfer.id;
          const source = [providerLabel[updated.provider], pikpak ? updated.proxy : updated.remote].filter(Boolean).join(' · ');
          const native = updated.native_ids[0];
          const percent = displayPercent(updated.progress);
          const directory = updated.status === 'completed' ? updated.destination_directory : undefined;
          const removeAction = updated.can_delete && <ConsoleButton size="sm" variant="ghost" disabled={retryingId === updated.id}
            leadingIcon={<ConsoleIcon name="trash" size={14} />}
            onClick={() => { setError(''); setAction({ kind: 'delete', id: transfer.id }); }}>删除记录</ConsoleButton>;
          return (
            <li className="nfc-cloud-transfer-row" key={transfer.id} data-transfer-id={transfer.id} data-speed-expanded={speedExpanded || undefined} tabIndex={-1}>
              <div className="nfc-cloud-transfer-heading">
                <div><strong title={native ? (pikpak ? '任务 #' : '原生任务 #') + native : undefined}>{title}</strong>
                  <span className="nfc-cloud-files-muted">{source}{speedExpanded && updated.destination ? ` → ${updated.destination}` : ''}</span>
                </div>
                <StatusBadge status={updated.status} label={preparing ? '准备中' : statusLabel[updated.status]} />
              </div>
              <div className="nfc-cloud-transfer-line">
                {(!pikpak || percent !== null) && <TransferProgress value={percent} label={title + '整笔复制进度'} />}
                {percent !== null && <span>{percent}%</span>}
                {speedExpanded && updated.bytes != null && updated.total_bytes != null &&
                  <span>{displayBytes(updated.bytes)} / {displayBytes(updated.total_bytes)}</span>}
                {!speedExpanded && updated.speed !== null && <span className="nfc-cloud-transfer-speed">
                  {displaySpeed(updated.speed, updated.speed_estimated)}</span>}
              </div>
              {directory && <div className="nfc-cloud-transfer-directory">
                <ConsoleIcon name="folder" size={14} />
                <code title={directory}>{directory}</code>
              </div>}
              {updated.error && <p className="nfc-cloud-files-error">{updated.error}</p>}
              {retryError?.id === updated.id && <p className="nfc-cloud-files-error" role="alert">{retryError.message}</p>}
              <div className="nfc-cloud-transfer-actions">
                {directory && <Link className="nfc-console-button nfc-console-button-primary nfc-console-button-sm nfc-cloud-open-destination"
                  to={'/dashboard?' + new URLSearchParams({ directory })}>
                  <ConsoleIcon name="folder-open" size={15} />打开目标目录
                </Link>}
                <ConsoleButton size="sm" variant="ghost" aria-expanded={expanded} aria-controls={detailId}
                  leadingIcon={<ConsoleIcon className="nfc-cloud-transfer-chevron" name="chevron-right" size={14} />}
                  onClick={() => onOpen(expanded ? null : transfer.id)}>{expanded ? '收起详情' : '查看详情'}</ConsoleButton>
                {updated.can_cancel && <ConsoleButton size="sm" variant="ghost"
                  onClick={() => { setError(''); setAction({ kind: 'cancel', id: transfer.id, waiting: isPikWaiting(updated) }); }}>{isPikWaiting(updated) ? '取消排队' : '取消复制'}</ConsoleButton>}
                {pikpak && updated.can_retry && <ConsoleButton size="sm" variant="primary"
                  disabled={!onRetry || mutate.isPending} loading={retryingId === updated.id}
                  leadingIcon={<ConsoleIcon name="refresh" size={13} />}
                  onClick={() => onRetry?.(updated)}>重试未完成项</ConsoleButton>}
                {!directory && removeAction}
              </div>
              <div id={detailId} hidden={!expanded}>
                {expanded && <>
                  {detail.isPending && <p className="nfc-cloud-files-muted" role="status">正在取得单文件进度…</p>}
                  {awaitingNative && <p className="nfc-cloud-files-muted" role="status">已提交，正在等待原服务报告进度…</p>}
                  {detail.isError && !awaitingNative && <p className="nfc-cloud-files-error" role="alert">详情暂不可用。</p>}
                  {(observed?.id === transfer.id || speedExpanded) && <TransferDetails key={transfer.id}
                    transfer={updated} configuration={configuration} histories={activity.histories} speeds={speeds} />}
                  {directory && removeAction && <div className="nfc-cloud-transfer-actions">{removeAction}</div>}
                </>}
              </div>
            </li>
          );
        })}
      </ul>
      {transfers.length > visibleCount && <div className="nfc-cloud-ledger-message">
        <ConsoleButton variant="ghost" size="sm" onClick={() => setVisibleCount(count => count + filePageSize)}>
          显示更多任务（{visibleCount} / {transfers.length}）
        </ConsoleButton>
      </div>}
    </div>
    {confirmation}
  </section>;
}
