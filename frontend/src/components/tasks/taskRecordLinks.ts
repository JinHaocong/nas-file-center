import type { TaskDetail } from '../../types/task';
import { sqliteIdText } from '../../utils/sqliteId';

/** Link only to records actually identified by this job's backend payload. */
export function taskSourceLink(task: Pick<TaskDetail, 'id' | 'job_type' | 'payload'> & Partial<Pick<TaskDetail, 'status'>>):
  { href: string; label: string } | null {
  const payload = task.payload || {};
  if (task.job_type === 'cloud-copy' && task.status === 'completed') {
    const source = sqliteIdText(payload.source_id);
    const remote = payload.remote_root;
    const directory = payload.local_root;
    if (source && typeof remote === 'string' && typeof directory === 'string') {
      return { href: '/download-verification?' + new URLSearchParams({ source, remote, directory }),
        label: '核对下载结果' };
    }
  }
  if (task.job_type === 'batch-plan-execute' || task.job_type === 'media-sort-plan-stage') {
    const id = sqliteIdText(payload.plan_id);
    return id ? { href: '/plans/' + id, label: '查看来源计划 #' + id } : null;
  }
  if (task.job_type === 'fclones-scan') {
    const id = sqliteIdText(payload.scan_job_id);
    return id ? { href: '/scans/' + id, label: '查看来源扫描 #' + id } : null;
  }
  if (task.job_type === 'media-dedupe-scan' || task.job_type === 'media-dedupe-execute') {
    const scan = sqliteIdText(task.job_type === 'media-dedupe-scan' ? task.id : payload.scan_id);
    return scan ? { href: '/media-dedupe?scan=' + scan, label: '查看智能媒体去重' } : null;
  }
  const id = sqliteIdText(task.id);
  if (id && task.job_type === 'media-organizer-preview') {
    return { href: '/batch?operation=media-organize&preview=' + id, label: '查看整理预览' };
  }
  if (id && task.job_type === 'media-organizer-batch') {
    return { href: '/batch?operation=media-organize&batch=' + id, label: '查看整理报告' };
  }
  if (id && task.job_type === 'album-organizer-preview') {
    return { href: '/batch?operation=media-organize&mode=album&album_preview=' + id, label: '查看相册预览' };
  }
  if (id && task.job_type === 'album-organizer-batch') {
    const params = new URLSearchParams({ operation: 'media-organize', mode: 'album', album_batch: id });
    const preview = sqliteIdText(payload.preview_job_id);
    if (preview) params.set('album_preview', preview);
    return { href: '/batch?' + params, label: '查看相册整理结果' };
  }
  return null;
}
