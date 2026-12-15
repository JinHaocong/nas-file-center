import type { QueryClient } from '@tanstack/react-query';
import type { MediaCleanupFeedback, MediaCleanupOptions, OrganizerReportCleanupFeedback, TaskStatus } from '../../types/task';

export interface TaskDeleteAvailability {
  enabled: boolean;
  reason: string | null;
}

/** Describe the organizer report outcomes returned by task deletion. */
export function formatReportCleanupFeedback(cleanup?: OrganizerReportCleanupFeedback): string {
  if (!cleanup) return '';
  const messages: string[] = [];
  if (cleanup.queued_count > 0) messages.push(`${cleanup.queued_count} 项报告已排队回收`);
  if (cleanup.retained_count > 0) messages.push(`${cleanup.retained_count} 项报告保留恢复资料`);
  return messages.join('，');
}

export function isMediaDedupeTask(kind: string) {
  return kind === 'media-dedupe-scan' || kind === 'media-dedupe-execute';
}

/** The job count already includes both the scan and its executions. */
export function formatMediaCleanupFeedback(result?: MediaCleanupFeedback, options?: MediaCleanupOptions): string {
  if (!result) return '';
  const messages: string[] = [];
  if (result.scan_count) messages.push(`已清理 ${result.scan_count} 次媒体去重的 ${result.job_count} 个任务`);
  if (result.fingerprint_count) messages.push(`移除 ${result.fingerprint_count.toLocaleString()} 条指纹`);
  if (result.ignore_count) messages.push(`移除 ${result.ignore_count.toLocaleString()} 条忽略记录`);
  if (options && result.scan_count) {
    const retained = [];
    if (!options.clear_media_cache && !result.fingerprint_count) retained.push('扫描缓存');
    if (!options.clear_media_ignores && !result.ignore_count) retained.push('忽略记录');
    if (retained.length) messages.push('已保留' + retained.join('和'));
  }
  if (result.skipped_count) messages.push(`跳过 ${result.skipped_count} 次状态不符或待核对的媒体去重`);
  return messages.join('，');
}

/** A single cleanup may delete sibling executions with IDs not present on this page. */
export function forgetMediaTasks(client: QueryClient) {
  client.removeQueries({ queryKey: ['mediaDedupe'] });
  client.removeQueries({ queryKey: ['tasksList'], type: 'inactive' });
  client.removeQueries({ queryKey: ['recentTasks'], type: 'inactive' });
  client.removeQueries({ queryKey: ['taskDetail'], type: 'inactive' });
  client.removeQueries({ queryKey: ['taskLogs'], type: 'inactive' });
}

export function getTaskDeleteAvailability(
  task: { status?: TaskStatus } | null | undefined
): TaskDeleteAvailability {
  if (!task || !task.status) {
    return { enabled: false, reason: '任务不存在' };
  }

  switch (task.status) {
    case 'completed':
    case 'failed':
    case 'cancelled':
      return { enabled: true, reason: null };
    case 'queued':
      return { enabled: false, reason: '排队中的任务不能删除' };
    case 'running':
      return { enabled: false, reason: '执行中的任务不能删除' };
    case 'paused':
      return { enabled: false, reason: '暂停中的任务不能删除，请先取消任务' };
    case 'cancel_requested':
      return { enabled: false, reason: '任务正在取消，请等待进入终态后再删除' };
    default:
      return { enabled: false, reason: '当前任务状态不支持删除' };
  }
}
