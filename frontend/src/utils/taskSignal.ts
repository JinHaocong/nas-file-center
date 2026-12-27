import type { ActiveQueueTask } from '../api/tasks';

export type TaskSignal = 'idle' | 'scan' | 'transfer' | 'success' | 'conflict' | 'offline';

/** Waiting and cancelling jobs do not have a running progress meter. */
export function runningSignal(job?: ActiveQueueTask) {
  if (!job || job.status !== 'running') return 'idle';
  return /^(cloud-copy|media-organizer-batch|album-organizer-batch|batch-plan-execute|plan-execute|media-dedupe-execute)$/.test(job.job_type)
    ? 'transfer' : 'scan';
}

/** No task names, paths or user input belong in tab icons. Unknown totals get a dot, never a made-up percentage. */
export function signalIcon(signal: TaskSignal, percent: number | null): string | null {
  if (signal === 'idle') return null;
  const boat = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40" height="40">
    <rect x="1" y="1" width="38" height="38" fill="#212220" rx="10" stroke="#99998f"/>
    <path d="M18.6 5v17l-8-4zM20.8 6v16l7.8-4zM3 16.8l14.8 6.5-7 3.2zM37 16.8 28.8 28H12zM7.6 32q4 1.6 9-.5 11 2.7 16-.4-7.5 5.5-14.5 2.6Q12 35.2 7.6 32Z" fill="#fffdf5"/>`;
  let badge: string;
  if (signal === 'scan' || signal === 'transfer') {
    const width = percent == null || !Number.isFinite(percent) ? null : Math.round(Math.min(100, Math.max(0, percent)) * .32);
    const meter = width === null ? '<circle cx="20" cy="34" r="2.6" fill="#ff854e"/>'
      : `<rect x="4" y="31.5" width="${width}" height="5" rx="2.5" fill="#ff854e"/>`;
    badge = `<circle cx="30" cy="9" r="4" fill="#ff804f"/><rect x="4" y="31.5" width="32" height="5" rx="2.5" fill="#686963"/>${meter}`;
  } else {
    const color = { success: '#64e0ad', conflict: '#ffb541', offline: '#ff795b' }[signal];
    const shape = { success: 'M25 10l3.4 3.4 6-7', conflict: 'M30 5v5m0 4v.3', offline: 'M26 6l8 8m-8 0 8-8' }[signal];
    badge = `<circle cx="30" cy="10" r="10" stroke="#222320" stroke-width="1.5" fill="${color}"/>
      <path d="${shape}" fill="none" stroke="#202221" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(boat + badge + '</svg>');
}
