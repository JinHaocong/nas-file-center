import type { ActiveQueueTask } from '../api/tasks';
import type { MediaBatchPreview, MediaBatchResult } from '../api/mediaOrganizerBatch';
import type { TaskDetail } from '../types/task';
import { sqliteIdText } from './sqliteId';
import { taskTypeLabel } from './taskTypeLabel';

export interface QueueOutcome {
  id: string;
  title: string;
  detail: string;
  href: string;
  label: string;
  attention: boolean;
}

/** Keep the most recent unresolved issues before successes, even for concurrent completions. */
export function mergeOutcomes(previous: QueueOutcome[], incoming: QueueOutcome[]): QueueOutcome[] {
  const byId = new Map(previous.slice().reverse().map(row => [row.id, row]));
  for (const row of incoming) {
    byId.delete(row.id);
    byId.set(row.id, row);
  }
  const recent = Array.from(byId.values()).reverse();
  return [...recent.filter(row => row.attention), ...recent.filter(row => !row.attention)].slice(0, 20);
}

/** Even when 20 entries are visible, a departure still needs an individual terminal-status check. */
export function toConfirm(previous: ActiveQueueTask[], snapshot: { items: ActiveQueueTask[]; total: number }) {
  const active = new Set(snapshot.items.map(task => task.id));
  return previous.filter(task => !active.has(task.id) && !!sqliteIdText(task.id));
}

/** Never cover an outstanding warning with a late success from the same queue. */
export function resultSignal(results: QueueOutcome[], incoming: QueueOutcome[], idle: boolean) {
  if (incoming.some(row => row.attention)) return 'conflict';
  if (idle && incoming.length && !results.some(row => row.attention)) return 'success';
}

export function taskOutcome(id: string, task: Pick<TaskDetail, 'id' | 'status' | 'progress' | 'job_type' | 'organizer_result'>): QueueOutcome | undefined {
  if (sqliteIdText(task.id) !== id || !['completed', 'cancelled', 'failed'].includes(task.status)) return;
  const completed = task.status === 'completed';
  const result = task.organizer_result;
  const attention = !completed || !!(result?.failed_count || result?.conflict_count);
  const suffix = completed ? attention ? '待核对' : '已完成' : task.status === 'failed' ? '失败' : '已取消';
  return { id, title: taskTypeLabel(task.job_type) + suffix, detail: task.progress.message || `任务 #${id}`,
    attention, label: '查看任务', href: '/tasks?' + new URLSearchParams({ task: id }) };
}

/** Keep the report's real counts and never send a user to a cleaned-up conflict list. */
export function organizerOutcome(job: { id: string; kind: 'preview' | 'batch' }, report: MediaBatchPreview | MediaBatchResult): QueueOutcome {
  const task = { id: job.id, label: '查看任务', href: '/tasks?' + new URLSearchParams({ task: job.id }) };
  if (report.status !== 'completed') {
    return { ...task, title: report.status === 'failed' ? '任务执行失败' : '任务已取消', detail: report.selection, attention: true };
  }
  const params = new URLSearchParams({ operation: 'media-organize', [job.kind]: job.id });
  if ('units' in report) {
    const summary = report.summary;
    const conflicts = summary?.blocked_count ?? 0;
    const pending = summary?.needs_assignment_count ?? 0;
    if (conflicts) params.set('preview_filter', 'blocked');
    const ready = (summary?.ready_count ?? 0) - (summary?.recycle_count ?? 0);
    const detail = summary ? [`${ready.toLocaleString()} 个目录待整理`, conflicts && `${conflicts.toLocaleString()} 处冲突`,
      pending && `${pending.toLocaleString()} 项待确认归属`, summary.recycle_count && `${summary.recycle_count.toLocaleString()} 项待回收`,
      summary.already_organized_count && `${summary.already_organized_count.toLocaleString()} 个已整理`].filter(Boolean).join(' · ') : report.selection;
    return { id: job.id, title: conflicts ? `${conflicts.toLocaleString()} 处冲突待核对` : pending ? '部分目录待确认归属' : '整理预览已生成', detail, href: '/batch?' + params,
      label: conflicts ? '查看冲突' : '查看预览', attention: !!(conflicts || pending) };
  }
  const { success_count: success, conflict_count: conflicts, failed_count: failures } = report.summary;
  const issue = failures ? 'failed' : conflicts ? 'conflict' : null;
  if (issue && !report.report_cleanup_status) params.set('result', issue);
  return { id: job.id, title: '整理任务已结束', attention: !!issue,
    detail: `成功 ${success.toLocaleString()} 项 · 冲突 ${conflicts.toLocaleString()} 项 · 失败 ${failures.toLocaleString()} 项`,
    href: '/batch?' + params, label: !issue || report.report_cleanup_status ? '查看报告' : failures ? '查看失败项' : '查看冲突' };
}
