import type { CloudFileProvider, CloudTransfers } from '../../api/cloudFiles';

export const transferPollMs = 3000;
export const speedWindowMs = 30_000;
const staleAfterMs = transferPollMs * 1.75;

export interface SpeedSample {
  at: number;
  speed: number | null;
  estimated: boolean;
}

interface TaskHistory {
  provider: CloudFileProvider;
  samples: SpeedSample[];
}
export type TransferSpeedHistory = Map<string, TaskHistory>;

/** Keep only actual poll results, coalescing manual refreshes within the same second. */
function appendSample(previous: SpeedSample[], sample: SpeedSample): SpeedSample[] {
  const latest = previous[previous.length - 1];
  if (latest && latest.at > sample.at) return previous;
  const cutoff = sample.at - speedWindowMs - staleAfterMs;
  const bucket = Math.floor(sample.at / 1000);
  return [...previous.filter(point => point.at >= cutoff && Math.floor(point.at / 1000) !== bucket), sample];
}

/** Apply a real list response, recording outages separately for each affected provider. */
export function observeTransferSpeeds(previous: TransferSpeedHistory, response: CloudTransfers | null, at: number): TransferSpeedHistory {
  const next: TransferSpeedHistory = new Map();
  const observed = new Set<string>();
  for (const task of response?.items ?? []) {
    observed.add(task.id);
    if (task.status !== 'running') continue;
    const speed = typeof task.speed === 'number' && Number.isFinite(task.speed) && task.speed >= 0 ? task.speed : null;
    next.set(task.id, { provider: task.provider, samples: appendSample(previous.get(task.id)?.samples ?? [],
      { at, speed, estimated: Boolean(task.speed_estimated) }) });
  }
  for (const [id, task] of previous) {
    if (!observed.has(id) && (!response || response.errors?.[task.provider])) {
      next.set(id, { ...task, samples: appendSample(task.samples, { at, speed: null, estimated: false }) });
    }
  }
  return next;
}

interface Gap { start: number; end: number }
export type MeasuredSpeed = SpeedSample & { speed: number };

/** Split the last 30 seconds at missing observations, including a stalled or suspended poll. */
export function transferSpeedWindow(task: TaskHistory | undefined, now: number) {
  const start = now - speedWindowMs;
  const history = task?.samples ?? [];
  const points = history.filter(point => point.at >= start && point.at <= now);
  const segments: MeasuredSpeed[][] = [];
  const gaps: Gap[] = [];
  let run: MeasuredSpeed[] = [];
  let previous: SpeedSample | undefined;
  for (const point of history) {
    if (point.at >= start) break;
    previous = point;
  }

  /** Shade only periods the client observed as missing; leave pre-observation space empty. */
  function gap(from: number, to: number) {
    const left = Math.max(from, start);
    const right = Math.min(to, now);
    if (right <= left) return;
    const tail = gaps[gaps.length - 1];
    if (tail && left <= tail.end) tail.end = Math.max(right, tail.end);
    else gaps.push({ start: left, end: right });
  }

  for (const point of points) {
    if (previous && point.at - previous.at > staleAfterMs) {
      run = [];
      gap(previous.at + transferPollMs / 2, point.at - transferPollMs / 2);
    }
    if (point.speed === null) {
      run = [];
      gap(point.at - transferPollMs / 2, point.at + transferPollMs / 2);
    } else {
      if (run.length === 0) segments.push(run);
      run.push({ ...point, speed: point.speed });
    }
    previous = point;
  }
  if (previous && now - previous.at > staleAfterMs) gap(previous.at + transferPollMs / 2, now);
  const latest = points[points.length - 1];
  const current = latest && latest.speed !== null && now - latest.at <= staleAfterMs ? latest : null;
  return { points, segments, gaps, current, start };
}
