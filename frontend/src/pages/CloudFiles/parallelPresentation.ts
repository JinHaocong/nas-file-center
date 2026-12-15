import type { CloudTransfer, CloudTransferFile } from '../../api/cloudFiles';
import { cloudChildPath, displayBytes, isLiveTransfer, isPikWaiting } from './presentation';

export const tabs = { active: '下载中', queue: '排队中', history: '已结束' };
export type PikTab = keyof typeof tabs;

export function pikTab(task: CloudTransfer): PikTab {
  if (isPikWaiting(task)) return 'queue';
  return isLiveTransfer(task.status) ? 'active' : 'history';
}

export function pikGroups(tasks: CloudTransfer[]) {
  const groups: Record<PikTab, CloudTransfer[]> = { active: [], queue: [], history: [] };
  for (const task of tasks) {
    if (task.provider === 'pikpak') groups[pikTab(task)].push(task);
  }
  groups.active.sort((a, b) => a.created_at.localeCompare(b.created_at));
  groups.queue.sort((a, b) => (a.queue_position ?? 0) - (b.queue_position ?? 0));
  return groups;
}

export function pikRunning(task: CloudTransfer): CloudTransferFile[] {
  return task.running_files ?? task.files.filter((item) => item.status === 'running');
}

/** Keep all IDs opaque. A new authorization or another parent must not inherit badges for the same name. */
export function entryTransfers(items: readonly CloudTransfer[], connection: string, path: string) {
  const result = new Map<string, CloudTransfer>();
  for (const item of items) {
    if (!connection || item.provider !== 'pikpak' || item.connection_id !== connection || item.path !== path)
      continue;
    for (const name of item.names) {
      const prev = result.get(name);
      if (
        !prev ||
        (isLiveTransfer(item.status) && !isLiveTransfer(prev.status)) ||
        (isLiveTransfer(prev.status) === isLiveTransfer(item.status) && item.created_at > prev.created_at)
      ) {
        result.set(name, item);
      }
    }
  }
  return result;
}

export function pikDestination(task: CloudTransfer): string {
  if (task.status === 'completed' && task.destination_directory) return task.destination_directory;
  return task.is_directory && task.names.length === 1
    ? cloudChildPath(task.destination, task.names[0])
    : task.destination;
}

export function percent(progress?: number | null): number | null {
  return progress != null && Number.isFinite(progress) && progress >= 0 && progress <= 100
    ? Math.round(progress)
    : null;
}

export function compactBytes(bytes?: number | null): string {
  return displayBytes(bytes).replace('.00 ', ' ');
}

export function rate(bytes?: number | null): string {
  const size = compactBytes(bytes);
  return size === '—' ? size : size + '/s';
}
