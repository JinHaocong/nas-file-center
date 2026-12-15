import type { CloudCopySubmission, CloudFileProvider, CloudFilesConfiguration, CloudTransfer, CloudTransferFile, CloudTransferStatus } from '../../api/cloudFiles';
import type { StructuredApiError } from '../../api/errors';

import { formatBytes } from '../../utils/format';

export const providerLabel: Record<CloudFileProvider, string> = { openlist: 'OpenList', rclone: 'rclone', pikpak: 'PikPak' };

/** Honor the tab preference only when its source is still available. */
export function chooseCloudProvider(config: CloudFilesConfiguration, preferred: string | null): CloudFileProvider | undefined {
  const available = (['pikpak', 'openlist', 'rclone'] as const).filter(key => config[key]?.enabled);
  return available.find(key => key === preferred) ?? available[0];
}

export const statusLabel: Record<CloudTransferStatus, string> = {
  submitting: '正在提交', queued: '排队中', running: '复制中', cancel_requested: '取消中',
  cancelled: '已取消', completed: '已完成', failed: '复制失败', unknown: '状态待确认',
};

const transferStage: Record<CloudTransferStatus, number> = {
  unknown: 0, submitting: 1, queued: 2, running: 3, cancel_requested: 4,
  cancelled: 5, completed: 5, failed: 5,
};

/** Only errors known to occur before the first native write can be retried immediately. */
export function cloudSubmissionRejected({ code, status }: StructuredApiError): boolean {
  return code === 'CLOUD_COPY_NOT_SUBMITTED' || code === 'PIKPAK_NETWORK' || code === 'PIKPAK_TIMEOUT' ||
    code === 'PIKPAK_INVALID_RESPONSE' || code === 'PIKPAK_NOT_FOUND' ||
    status === 403 || status === 409 || status === 422;
}

/** Use server-provided counts without treating unacknowledged objects as submitted. */
export function formatCloudSubmission(receipt: CloudCopySubmission): string {
  const skipped = receipt.skipped_names?.length ?? 0;
  const skipText = skipped ? '已跳过 ' + skipped + ' 个已有文件' : '';
  if (!('id' in receipt)) return skipText || '没有新的复制任务';
  const confirmed = receipt.submitted_count;
  const count = typeof confirmed === 'number' && Number.isSafeInteger(confirmed) && confirmed >= 0 ? confirmed : null;
  const title = receipt.error
    ? [count === null ? '' : '已确认提交 ' + count + ' 项', '部分提交结果待确认'].filter(Boolean).join('，')
    : count === null ? '复制任务已提交' : '已提交 ' + count + ' 项';
  return [title, skipText].filter(Boolean).join('，');
}

/** Take the latest observed status, including a provider that can no longer confirm an outcome. */
export function latestTransferSnapshot(current: CloudTransfer, next?: CloudTransfer, currentAt = 0, nextAt = 0): CloudTransfer {
  if (next?.id !== current.id || next.provider !== current.provider || nextAt < currentAt) return current;
  if (next.status === 'unknown' ? nextAt <= currentAt : transferStage[next.status] < transferStage[current.status]) return current;
  return next;
}

interface CloudTransferObservation { transfer: CloudTransfer; at: number }
export type CloudReceiptObservations = ReadonlyMap<string, CloudTransferObservation>;

/** Match the provider's canonical identity, retaining the rclone execution ID from the receipt. */
function receiptTaskIds(receipt: CloudTransfer): Set<string> {
  const first = receipt.native_ids[0];
  const suffix = first && `.${first}`;
  if (!suffix || !receipt.id.endsWith(suffix)) return new Set([receipt.id]);
  const prefix = receipt.id.slice(0, -first.length);
  return new Set(receipt.native_ids.map(id => prefix + id));
}

/** Retain one latest observation per accepted native task, even while a provider listing is unavailable. */
export function observeCloudReceipt(receipt: CloudTransfer, previous: CloudReceiptObservations,
  observations: CloudTransferObservation[]): CloudReceiptObservations {
  const ids = receiptTaskIds(receipt);
  const next = new Map(previous);
  for (const observation of observations) {
    const { transfer, at } = observation;
    if (transfer.provider !== receipt.provider || !ids.has(transfer.id)) continue;
    const original = next.get(transfer.id);
    if (original && at < original.at) continue;
    const current = original?.transfer ?? (transfer.id === receipt.id ? receipt : undefined);
    if (!current || latestTransferSnapshot(current, transfer, original?.at ?? 0, at) === transfer) {
      next.set(transfer.id, observation);
    }
  }
  // List and detail may report the same millisecond. Preserve the final reference when neither advanced.
  const changed = next.size !== previous.size || [...next].some(([id, value]) => {
    const original = previous.get(id);
    return value.at !== original?.at || value.transfer !== original.transfer;
  });
  return changed ? next : previous;
}

/** Append a literal source name to a provider directory or NAS target. */
export function cloudChildPath(parent: string, name: string): string {
  return parent ? `${parent.replace(/\/+$/, '')}/${name}` : name;
}

/** Keep the selected source recognizable when one receipt represents several items. */
export function transferName(transfer: CloudTransfer): string {
  return transfer.names.length > 1 ? transfer.names[0] + ' 等 ' + transfer.names.length + ' 项'
    : transfer.names[0] || '云端复制';
}

interface CloudReceiptPresentation {
  title: string;
  tone: 'neutral' | 'success' | 'warning' | 'error';
  description?: string;
  target?: string;
  directory?: string;
  skipped?: string;
  taskId?: string;
}

/** Summarize a multi-task receipt using the actually reported phases of its accepted jobs. */
function presentCloudBatch(receipt: CloudTransfer & { submitted_count?: number }, tasks: CloudTransfer[], expected: number,
  destination: string): CloudReceiptPresentation {
  const completed = tasks.filter(task => task.status === 'completed');
  const progress = `已确认 ${completed.length} / ${expected} 个原生任务完成`;
  const failed = tasks.find(task => task.status === 'failed');
  if (failed) {
    const label = failed.native_ids.length === 1 ? transferName(failed) : `原生任务 #${failed.native_ids[0] ?? failed.id}`;
    const reason = failed.error?.includes(label) ? failed.error : `${label} · ${failed.error || '复制失败'}`;
    const hasCopiedFile = tasks.some(task => task.files.some(file => file.status === 'completed') ||
      (task.completion_statistics?.files ?? 0) > 0);
    return { title: '复制未完成', tone: 'error', taskId: failed.id,
      description: [reason, progress, hasCopiedFile ? '已复制的文件仍在 NAS' : ''].filter(Boolean).join(' · ') };
  }
  if (completed.length === expected) {
    const directory = completed[0].destination_directory;
    const common = directory && completed.every(task => task.destination_directory === directory) ? directory : undefined;
    return { title: '复制完成', tone: 'success', description: receipt.submitted_count
      ? `已复制 ${receipt.submitted_count.toLocaleString()} 项` : progress,
      directory: common, target: common || `NAS 目标 ${destination}`, taskId: receipt.id };
  }
  const cancelled = tasks.find(task => task.status === 'cancelled');
  if (cancelled) return { title: '复制未完成', tone: 'warning', taskId: cancelled.id, description: `${progress} · 包含已取消任务` };
  const active = tasks.find(task => task.status === 'running' || task.status === 'cancel_requested');
  if (active) return { title: '正在复制', tone: 'neutral', taskId: active.id, description: progress, target: `NAS 目标 ${destination}` };
  if (tasks.some(task => task.status === 'unknown') || (completed.length > 0 && tasks.length < expected)) {
    return { title: '复制状态待确认', tone: 'warning', taskId: receipt.id, description: progress };
  }
  const queued = tasks.find(task => task.status === 'queued' || task.status === 'submitting');
  return { title: '已提交，等待开始', tone: 'neutral', taskId: queued?.id || receipt.id,
    description: `${completed.length ? progress + ' · ' : ''}${providerLabel[receipt.provider]} 已接收任务 · NAS 目标 ${destination}` };
}

/** Show the observed copy phase and keep skip counts and unconfirmed submissions explicit. */
export function presentCloudReceipt(receipt: CloudCopySubmission, observations: CloudReceiptObservations,
  destination: string, projectedDestination?: string): CloudReceiptPresentation {
  if (!('id' in receipt)) return { title: formatCloudSubmission(receipt), tone: 'success', description: `NAS 目标 ${destination}` };
  if (receipt.error) return { title: formatCloudSubmission(receipt), tone: 'warning', description: `NAS 目标 ${destination}` };

  const transfer = observations.get(receipt.id)?.transfer ?? receipt;
  // A directory can yield more skipped paths after the top-level preflight has returned.
  const skippedCount = new Set([...(receipt.skipped_names ?? []), ...(transfer.skipped_names ?? [])]).size;
  const skipped = skippedCount ? `已跳过 ${skippedCount} 个已有文件` : undefined;
  const expected = Math.max(1, receipt.native_ids.length, receipt.submitted_count ?? 0);
  if (expected > 1) {
    const tasks = [...receiptTaskIds(receipt)].flatMap(id => {
      const task = observations.get(id)?.transfer ?? (id === receipt.id ? transfer : undefined);
      return task ? [task] : [];
    });
    return { ...presentCloudBatch(receipt, tasks, expected, destination), skipped };
  }
  switch (transfer.status) {
    case 'running':
      return { title: '正在复制', tone: 'neutral', description: `${transferName(transfer)} →`,
        target: projectedDestination || destination, skipped };
    case 'completed': {
      const stats = transfer.completion_statistics;
      const description = stats ? `已复制 ${stats.files.toLocaleString()} 个文件 · ${displayBytes(stats.bytes)}`
        : receipt.submitted_count ? `已复制 ${receipt.submitted_count.toLocaleString()} 项` : undefined;
      return { title: '复制完成', tone: 'success', description,
        target: transfer.destination_directory || `NAS 目标 ${destination}`, directory: transfer.destination_directory, skipped };
    }
    case 'failed': {
      const completedFile = (transfer.completed_files ?? 0) > (transfer.skipped_names?.length ?? 0) || transfer.files.some(file => file.status === 'completed' && !file.skipped);
      const description = `${transfer.error || '请查看失败明细。'}${completedFile ? ' · 已复制的文件仍在 NAS' : ''}`;
      return { title: '复制未完成', tone: 'error', description, skipped };
    }
    case 'cancel_requested':
      return { title: '正在取消复制', tone: 'neutral', description: `NAS 目标 ${destination}`, skipped };
    case 'cancelled':
      return { title: '复制已取消', tone: 'warning', description: `NAS 目标 ${destination}`, skipped };
    case 'unknown':
      return { title: '复制状态待确认', tone: 'warning', description: `NAS 目标 ${destination}`, skipped };
    case 'submitting':
      return { title: '等待提交确认', tone: 'neutral', description: `NAS 目标 ${destination}`, skipped };
    case 'queued':
      if (isPikWaiting(transfer)) {
        return { title: '已加入下载队列', tone: 'neutral', skipped,
          description: transferName(transfer) + ' · 有空位时自动开始' };
      }
      return { title: transfer.provider === 'pikpak' ? '正在获取下载链接' : '已提交，等待开始', tone: 'neutral',
        description: `${providerLabel[transfer.provider]} 已接收任务 · NAS 目标 ${destination}`, skipped };
  }
}

// A queued CLI task already admitted by the scheduler is resolving its files.
export function isPikWaiting(task: CloudTransfer): boolean {
  return task.provider === 'pikpak' && task.status === 'queued' && (task.queue_position ?? 0) > 0;
}

/** Read a compact display type from the real file name and retain generic labels for unknown types. */
export function describeCloudFile(name: string, directory = false) {
  const extension = /\.([A-Za-z0-9]{1,8})$/.exec(name.slice(1))?.[1].toUpperCase();
  const label = directory ? '文件夹' : extension || '文件';
  const icon = directory ? 'folder'
    : /^(MP4|MOV|MKV|AVI|WEBM|MPEG)$/.test(label) ? 'play'
      : /^(MP3|WAV|FLAC|M4A|AAC|OGG)$/.test(label) ? 'activity'
        : /^(PNG|JPE?G|WEBP|GIF|SVG|AVIF|HEIC)$/.test(label) ? 'image'
          : /^(ZIP|RAR|7Z|TAR|GZ|BZ2|XZ)$/.test(label) ? 'archive' : 'file-text';
  return { label, icon } as const;
}

/** Keep polling only while the provider may report a newer outcome. */
export function isLiveTransfer(status: CloudTransferStatus | undefined): boolean {
  return status === 'submitting' || status === 'queued' || status === 'running' || status === 'cancel_requested';
}

/** Read an optional byte counter without turning missing telemetry into zero. */
export function displayBytes(bytes: number | null | undefined): string {
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? formatBytes(bytes) : '—';
}

/** Mark derived throughput separately from an authoritative native speed. */
export function displaySpeed(bytesPerSecond: number | null | undefined, estimated = false): string {
  const formatted = displayBytes(bytesPerSecond);
  return formatted === '—' ? formatted : formatted + '/s' + (estimated ? '（估算）' : '');
}

/** Estimate throughput only across consecutive observations of the same running file. */
export function estimateOpenListSpeed(previous: CloudTransfer, current: CloudTransfer, elapsedMs: number): CloudTransfer {
  if (current.provider !== 'openlist' || previous.id !== current.id || elapsedMs < 500 || elapsedMs > 15_000) return current;
  const previousFiles = new Map<string, CloudTransferFile | null>();
  for (const file of previous.files) {
    previousFiles.set(file.name, previousFiles.has(file.name) ? null : file);
  }
  const files = current.files.map(file => {
    const older = previousFiles.get(file.name);
    if (!older || file.status !== 'running' || older.status !== 'running' || file.speed !== null ||
        file.bytes === null || older.bytes === null || file.total_bytes === null ||
        file.total_bytes !== older.total_bytes || file.total_bytes <= 0 ||
        file.bytes > file.total_bytes || older.bytes < 0 || file.bytes < older.bytes) return file;
    const speed = (file.bytes - older.bytes) * 1000 / elapsedMs;
    return Number.isFinite(speed) ? { ...file, speed, speed_estimated: true } : file;
  });
  const runningFiles = files.filter(file => file.status === 'running');
  const canEstimateTotal = current.speed === null && runningFiles.length > 0 && runningFiles.every(file => file.speed !== null);
  return {
    ...current,
    files,
    speed: canEstimateTotal ? runningFiles.reduce((sum, file) => sum + (file.speed ?? 0), 0) : current.speed,
    speed_estimated: canEstimateTotal || current.speed_estimated,
  };
}

/** Construct the installed provider's transfer page beneath its configured base URL. */
export function nativeTransferPage(provider: CloudFileProvider, address?: string | null): string | undefined {
  if (!address || provider === 'pikpak') return undefined;
  try {
    const url = new URL(address);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    const terminal = provider === 'openlist' ? '/@manage/tasks/copy' : '/transfers';
    url.pathname = url.pathname.replace(/\/+$/, '') + terminal;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

/** Open a finished OpenList folder's verification with exact provider and destination paths. */
export function verificationPage(verification: CloudTransfer['verification']): string {
  if (!verification) return '/download-verification';
  return '/download-verification?' + new URLSearchParams({
    source: verification.source_id,
    remote: verification.remote_root,
    directory: verification.local_root,
  });
}
