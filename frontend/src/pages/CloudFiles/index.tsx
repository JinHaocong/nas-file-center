import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleHelp } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { DataPanel } from '../../components/ui/DataPanel';
import { PageHeader } from '../../components/ui/PageHeader';
import { CloudCopyNotice } from './CloudCopyNotice';

import { cloudFilesApi, type CloudCopySubmission, type CloudFileProvider, type CloudFilesConfiguration, type CloudTransfer } from '../../api/cloudFiles';
import { getStructuredApiError } from '../../api/errors';

import { useAuth } from '../../contexts/AuthContext';
import { useTitle } from '../../hooks/useTitle';
import { CloudBrowser } from './CloudBrowser';
import { Account, Connect, Popup, usePik, type PikState } from './PikConnect';
import { cloudTransfersKey, TransferLedger, useCloudTransferDetail, useCloudTransferList, type RecentTransfer } from './TransferLedger';
import { isPikWaiting, chooseCloudProvider, isLiveTransfer, observeCloudReceipt, presentCloudReceipt, providerLabel, type CloudReceiptObservations } from './presentation';

const providers = ['openlist', 'rclone', 'pikpak'] as const;
const providerPreference = 'nfc:cloud-files:provider';
const nativeDiscoveryWindow = 20_000;
const emptyObservations: CloudReceiptObservations = new Map();

interface CopyReceipt {
  result: CloudCopySubmission;
  destination: string;
  projectedDestination?: string;
  observations?: CloudReceiptObservations;
}

interface WorkspaceProps {
  configuration: CloudFilesConfiguration;
  provider?: CloudFileProvider;
  onProviderChange: (provider: CloudFileProvider) => void;
  pik: PikState;
}

/** Save only the selected service in this tab, never an account, path or token. */
function readProviderPreference() {
  try { return sessionStorage.getItem(providerPreference); } catch { return null; }
}

/** Present selection and the native task ledger in the same independent workspace. */
function CloudWorkspace({ configuration, provider, onProviderChange, pik }: WorkspaceProps) {
  const queries = useQueryClient();
  const location = useLocation();
  const openedReceipt = useRef<string>();
  const [openId, setOpenId] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentTransfer[]>([]);
  const [receipt, setReceipt] = useState<CopyReceipt | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [keepTransfersOpen, setKeepTransfersOpen] = useState(false);
  const [dismissedTransfers, setDismissedTransfers] = useState<ReadonlySet<string>>(new Set());
  const transferTrigger = useRef<HTMLButtonElement>(null);
  const activeProviderTab = useRef<HTMLButtonElement>(null);
  const focusProvider = useRef(false);
  const focusTransferTrigger = useRef(false);
  const retrying = useRef(false);
  const [ledgerFocus, setLedgerFocus] = useState<{ id: string | null } | null>(null);
  const activity = useCloudTransferList(configuration.enabled, recent);
  const taskDetail = useCloudTransferDetail(openId, activity.transfers.find(transfer => transfer.id === openId));
  const receiptTransfer = receipt && 'id' in receipt.result ? receipt.result : undefined;
  const previous = receipt?.observations ?? emptyObservations;
  const listed = activity.list.data?.items.map(transfer => ({ transfer, at: activity.list.dataUpdatedAt })) ?? [];
  if (!taskDetail.detail.isError && taskDetail.observed) {
    listed.push({ transfer: taskDetail.observed, at: taskDetail.detail.dataUpdatedAt });
  }
  const observations = receiptTransfer ? observeCloudReceipt(receiptTransfer, previous, listed) : previous;
  const liveIds = activity.transfers.filter(transfer => isLiveTransfer(transfer.status)).map(transfer => transfer.id);
  const historyCount = activity.transfers.length - liveIds.length;
  const transferWarning = activity.list.isError || Object.values(activity.list.data?.errors || {}).some(Boolean);
  const transfersOpen = keepTransfersOpen || openId !== null || liveIds.some(id => !dismissedTransfers.has(id));
  const service = provider ? configuration[provider] : undefined;
  const hasPik = Boolean(configuration.pikpak?.enabled);
  const linked = pik.linked && Boolean(pik.linkKey);
  const activePik = activity.transfers.some(task => task.provider === 'pikpak' && isLiveTransfer(task.status));

  useEffect(() => {
    // A temporary provider outage must leave the last known receipt visible, including its terminal outcome.
    if (receipt && observations !== previous) {
      setReceipt(current => current === receipt ? { ...current, observations } : current);
    }
  }, [observations, previous, receipt]);

  useLayoutEffect(() => {
    if (!focusProvider.current) return;
    focusProvider.current = false;
    activeProviderTab.current?.focus({ preventScroll: true });
  }, [provider]);

  useLayoutEffect(() => {
    if (!focusTransferTrigger.current || transfersOpen) return;
    focusTransferTrigger.current = false;
    transferTrigger.current?.focus({ preventScroll: !window.matchMedia('(max-width: 860px)').matches });
  }, [transfersOpen]);

  /** Restore focus to the active source after switching the keyed browser pane. */
  function chooseProvider(next: CloudFileProvider) {
    if (next === provider) return;
    focusProvider.current = true;
    onProviderChange(next);
  }

  /** Fold explicitly and restore the toolbar entry, preserving a newly discovered task's ability to reveal the pane. */
  function collapseTransfers() {
    setOpenId(null);
    setKeepTransfersOpen(false);
    setLedgerFocus(null);
    setDismissedTransfers(new Set(liveIds));
    focusTransferTrigger.current = true;
  }

  /** Open the current receipt in the ledger and focus its row without changing the file selection. */
  function revealTransfer(id: string | null) {
    setKeepTransfersOpen(true);
    setOpenId(id);
    setLedgerFocus({ id });
  }

  // Only a current, authenticated provider result can authorize opening the referenced detail.
  useEffect(() => {
    const id = location.state?.cloudTransferId;
    if (typeof id !== 'string' || openedReceipt.current === location.key || !activity.list.isSuccess || activity.list.isFetching) return;
    openedReceipt.current = location.key;
    const match = activity.list.data.items.find(item => item.id === id);
    if (!match) {
      setKeepTransfersOpen(true);
      return;
    }
    revealTransfer(match.id);
  }, [location.key, location.state, activity.list.isSuccess, activity.list.isFetching, activity.list.data]);

  /** Show a new receipt immediately while the native state is polled independently. */
  function openReceipt(receipt: CloudCopySubmission, destination: string, projectedDestination?: string) {
    setReceipt({ result: receipt, destination, projectedDestination });
    if (!('id' in receipt)) return;
    queries.setQueryData([...cloudTransfersKey, receipt.id], receipt);
    const now = Date.now();
    setRecent(current => [{ receipt, expires: now + nativeDiscoveryWindow },
      ...current.filter(item => item.receipt.id !== receipt.id && item.expires > now)].slice(0, 30));
    if (receipt.provider === 'pikpak' && activity.list.data?.pikpak) {
      setOpenId(null);
      setKeepTransfersOpen(true);
      setLedgerFocus({ id: receipt.id });
    } else setOpenId(receipt.id);
    void queries.invalidateQueries({ queryKey: cloudTransfersKey });
  }

  // The original manifest belongs to the server. A retry never reconstructs it from the visible rows.
  const retry = useMutation({
    mutationFn: (task: Pick<CloudTransfer, 'id' | 'destination'>) => cloudFilesApi.retry(task.id),
    retry: false,
    onSuccess: (receipt, task) => {
      pik.show(false);
      openReceipt(receipt, 'id' in receipt ? receipt.destination : task.destination);
      if (!('id' in receipt)) collapseTransfers();
    },
    onError: error => {
      if (getStructuredApiError(error).code === 'PIKPAK_REVOKED') pik.refresh();
    },
    onSettled: receipt => {
      retrying.current = false;
      // openReceipt already invalidated the ledger when a new job was returned.
      if (!receipt || !('id' in receipt)) void queries.invalidateQueries({ queryKey: cloudTransfersKey });
    },
  });
  const canRetry = configuration.writable && linked && !submitting && !retry.isPending;
  function retryTransfer(task: CloudTransfer) {
    if (!canRetry || retrying.current || task.provider !== 'pikpak' || !task.can_retry) return;
    retrying.current = true;
    retry.mutate({ id: task.id, destination: task.destination });
  }

  const browserReady = Boolean(provider && service && configuration.local_root && configuration.enabled);
  const pikSelected = provider === 'pikpak';
  const parallel = pikSelected && linked ? activity.list.data?.pikpak : undefined;
  const queued = activity.transfers.filter(isPikWaiting).length;
  const transferCount = parallel && (parallel.active_tasks || queued)
    ? parallel.active_tasks + ' 个下载中' + (queued ? ' · ' + queued + ' 个排队' : '')
    : liveIds.length > 0 ? liveIds.length + ' 个进行中' : historyCount > 0
      ? historyCount + ' 条记录' : activity.list.isPending ? '读取中' : '无任务';
  const sourceTabs = <div className="nfc-cloud-provider-control" role="group" aria-label="云端来源" data-provider={provider}>
    {providers.filter(item => item !== 'pikpak' || hasPik).map(item => (
      <ConsoleButton key={item} ref={provider === item ? activeProviderTab : undefined} size="sm" variant="ghost"
        disabled={!configuration[item]?.enabled || submitting || retry.isPending} aria-pressed={provider === item}
        onClick={() => chooseProvider(item)}>{providerLabel[item]}</ConsoleButton>
    ))}
  </div>;
  const transferToggle = <ConsoleButton ref={transferTrigger} size="sm" variant="ghost" className="nfc-cloud-transfer-trigger"
    title="传输任务" aria-label="传输任务" aria-expanded={transfersOpen} aria-describedby="nfc-cloud-transfer-summary"
    aria-controls={transfersOpen ? 'nfc-cloud-files-transfers' : undefined}
    leadingIcon={<ConsoleIcon name="activity" size={16} />}
    onClick={() => {
      if (transfersOpen) collapseTransfers();
      else if (window.matchMedia('(max-width: 860px)').matches) revealTransfer(null);
      else setKeepTransfersOpen(true);
    }}>
    <span>传输任务</span>
    <span className="nfc-cloud-transfer-trigger-count" id="nfc-cloud-transfer-summary">
      {transferCount}
      {transferWarning && <span className="nfc-cloud-transfer-trigger-warning"> · 读取异常</span>}
    </span>
  </ConsoleButton>;
  const sourceActions = <>{pikSelected && <Account p={pik} />}{transferToggle}</>;
  const result = receipt && presentCloudReceipt(receipt.result, observations, receipt.destination, receipt.projectedDestination);
  const receiptActionId = result?.taskId ?? receiptTransfer?.id;
  const receiptNotice = result && <CloudCopyNotice tone={result.tone} title={result.title}
    action={result.directory ? <Link className="nfc-console-button nfc-console-button-primary nfc-console-button-sm"
      to={'/dashboard?' + new URLSearchParams({ directory: result.directory })}>
      <ConsoleIcon name="folder-open" size={15} />打开目标目录
    </Link> : receiptActionId && <ConsoleButton size="sm"
      variant={result.title === '已提交，等待开始' || result.title === '正在获取下载链接' ? 'primary' : 'secondary'}
      onClick={() => {
        if (parallel && result.title === '已加入下载队列') {
          setOpenId(null); setKeepTransfersOpen(true); setLedgerFocus({ id: receiptActionId ?? null });
        } else revealTransfer(receiptActionId);
      }}
      leadingIcon={result.tone !== 'error' && <ConsoleIcon name="arrow-right" size={15} />}>
      {result.tone === 'error' ? '查看失败明细' : result.title === '已加入下载队列' ? '查看排队任务' : '查看传输'}
    </ConsoleButton>}>
    {[result.description, result.target].filter(Boolean).join(result.description?.endsWith('→') ? ' ' : ' · ')}
    {result.skipped && <> · {result.skipped}</>}
    {receiptTransfer?.error && <div>请先核对原生传输的结果，再重新选择要提交的项目。</div>}
  </CloudCopyNotice>;
  const justLinked = pikSelected && pik.fresh && <CloudCopyNotice title="PikPak 已连接" tone="success"
    action={<ConsoleButton size="sm" variant="ghost" onClick={() => pik.show(false)}
      aria-label="关闭授权提示" leadingIcon={<ConsoleIcon name="x" size={15} />} />}>
    {configuration.writable ? '已获得文件读取权限，可选择文件或文件夹复制到 NAS。' : '已获得文件读取权限，当前 NAS 为只读模式。'}
  </CloudCopyNotice>;
  return (
    <div className="nfc-cloud-files-layout" data-transfers-open={transfersOpen ? 'true' : undefined}
      data-pik={hasPik ? (pikSelected ? (linked ? 'files' : 'connect') : 'other') : undefined}
      data-browser-ready={browserReady || undefined} data-has-copy-receipt={Boolean(receipt) || undefined}>
      <div className="nfc-cloud-files-sources">
        {pikSelected && !linked && browserReady ? (
          <section className="nfc-cloud-files-browser" aria-label="PikPak 连接">
            <div className="nfc-cloud-provider-switch">{sourceTabs}<div className="nfc-cloud-source-actions">{sourceActions}</div></div>
            <Connect p={pik} />
          </section>
        ) : provider && service && configuration.local_root && configuration.enabled ? (
          <CloudBrowser key={JSON.stringify([provider, configuration.local_root, pikSelected ? pik.linkKey : null])}
            provider={provider} pik={pikSelected ? { linkKey: pik.linkKey, refresh: pik.refresh } : undefined}
            parallel={parallel} transfers={activity.transfers}
            name={service.name || providerLabel[provider]} localRoot={configuration.local_root}
            sourceTabs={sourceTabs} transferToggle={sourceActions} receiptNotice={justLinked || receiptNotice}
            writable={configuration.writable && !retry.isPending} onSubmitted={openReceipt}
            onSubmitStart={() => { pik.show(false); setReceipt(null); setSubmitting(true); }}
            onSubmitFinish={() => setSubmitting(false)} onViewTransfers={() => revealTransfer(null)} />
        ) : <>
          <div className="nfc-cloud-provider-switch">{sourceTabs}{transferToggle}</div>
          <DataPanel title="云端目录"><ConsoleEmpty title="云端复制尚未配置"
            description={hasPik ? '请配置允许写入的 NAS 目录。' : '为此部署配置 OpenList 或 rclone，以及允许写入的 NAS 目录。'} /></DataPanel>
        </>}
      </div>
      {hasPik && <Popup p={pik} localRoot={configuration.local_root} busy={activePik || retry.isPending || (pikSelected && submitting)} />}
      {transfersOpen && <TransferLedger key={provider} showParallel={Boolean(parallel)} configuration={configuration} activity={activity} taskDetail={taskDetail}
        onRetry={canRetry ? retryTransfer : undefined} retryingId={retry.isPending ? retry.variables.id : undefined}
        retryError={retry.isError ? { id: retry.variables.id, message: getStructuredApiError(retry.error).message } : undefined}
        openId={openId} onOpen={setOpenId} focusRequest={ledgerFocus} onInteract={() => setKeepTransfersOpen(true)}
        onCollapse={collapseTransfers} onDismissReceipt={id => {
          setRecent(current => current.filter(item => item.receipt.id !== id));
          if (receiptTransfer?.id === id) setReceipt(null);
        }} />}
    </div>
  );
}

/** Serve the cloud workspace and keep provider connections behind the admin session. */
export function CloudFilesPage() {
  useTitle('云端文件');
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const config = useQuery({
    queryKey: ['cloud-files', 'configuration'], queryFn: cloudFilesApi.configuration,
    retry: false, enabled: isAdmin,
  });
  const hasPik = Boolean(isAdmin && config.data?.pikpak?.enabled);
  const pik = usePik(hasPik);
  const [preferred, setPreferred] = useState(readProviderPreference);
  const provider = config.data ? chooseCloudProvider(config.data, preferred) : undefined;
  function selectProvider(next: CloudFileProvider) {
    setPreferred(next);
    if (hasPik) {
      try { sessionStorage.setItem(providerPreference, next); } catch { /* Keep the current in-memory choice. */ }
    }
  }

  return (
    <div className="nfc-operations-page nfc-page-layout-workbench nfc-tool-workspace nfc-cloud-files-page"
      data-pikpak-active={provider === 'pikpak' || undefined}>
      <PageHeader className="nfc-cloud-files-header" title="云端文件"
        actions={isAdmin && (provider === 'pikpak' ? <ConsoleButton variant="ghost" size="sm" className="pp-guide-trigger"
          leadingIcon={<CircleHelp size={15} />} onClick={() => pik.open('instructions')}>授权指引</ConsoleButton>
          : <Link className="nfc-console-button nfc-console-button-ghost nfc-console-button-sm"
            to="/download-sources"><ConsoleIcon name="settings" size={15} />管理 OpenList 来源</Link>)} />
      {!isAdmin && <DataPanel title="云端访问"><ConsoleEmpty title="仅管理员可以管理云端文件和传输。" /></DataPanel>}
      {isAdmin && config.isPending && <p className="nfc-cloud-files-muted" role="status">正在读取云端配置…</p>}
      {isAdmin && config.isError && <div className="nfc-cloud-files-failure" role="alert">
        <span>无法读取云端配置。</span>
        <ConsoleButton size="sm" onClick={() => { void config.refetch(); }}>重试</ConsoleButton>
      </div>}
      {isAdmin && config.data && <CloudWorkspace configuration={config.data} provider={provider} pik={pik}
        onProviderChange={selectProvider} />}
    </div>
  );
}
