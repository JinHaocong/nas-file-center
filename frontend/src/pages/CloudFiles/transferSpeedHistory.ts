import type { CloudFileProvider, CloudTransfer, CloudTransfers } from '../../api/cloudFiles';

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

/** Preserve an observed zero and reject absent or invalid throughput. */
function observedSpeed(speed: number | null): number | null {
  return typeof speed === 'number' && Number.isFinite(speed) && speed >= 0 ? speed : null;
}

/** Keep only actual poll results, coalescing manual refreshes within the same second. */
function appendSample(previous: SpeedSample[], sample: SpeedSample): SpeedSample[] {
  const latest = previous[previous.length - 1];
  if (latest && latest.at > sample.at) return previous;
  const cutoff = sample.at - speedWindowMs - staleAfterMs;
  const bucket = Math.floor(sample.at / 1000);
  if (sample.speed === null && latest?.speed != null && Math.floor(latest.at / 1000) === bucket) return previous;
  return [...previous.filter(point => point.at >= cutoff && Math.floor(point.at / 1000) !== bucket), sample];
}

/** Apply a real list response, recording outages separately for each affected provider. */
export function observeTransferSpeeds(previous: TransferSpeedHistory, response: CloudTransfers | null, at: number): TransferSpeedHistory {
  const next: TransferSpeedHistory = new Map();
  const observed = new Set<string>();
  for (const task of response?.items ?? []) {
    observed.add(task.id);
    if (task.status !== 'running') continue;
    const speed = observedSpeed(task.speed);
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

/** Keep recent detail observations by task so switching rows preserves their measured history. */
export function observeTransferDetailSpeed(previous: TransferSpeedHistory, task: CloudTransfer, at: number): TransferSpeedHistory {
  const cutoff = at - speedWindowMs - staleAfterMs;
  const next: TransferSpeedHistory = new Map();
  for (const [id, history] of previous) {
    const samples = history.samples.filter(sample => sample.at >= cutoff);
    if (samples.length) next.set(id, { ...history, samples });
  }
  const history = next.get(task.id);
  const prior = history?.provider === task.provider ? history.samples : [];
  if (task.status !== 'running') {
    if (at >= (prior[prior.length - 1]?.at ?? 0)) next.delete(task.id);
    return next;
  }
  const speed = observedSpeed(task.speed);
  if (speed !== null) next.set(task.id, { provider: task.provider,
    samples: appendSample(prior, { at, speed, estimated: Boolean(task.speed_estimated) }) });
  return next;
}

/** Prefer list measurements and use detail observations once within half a poll of a missing sample. */
function combineSpeedSamples(primary: SpeedSample[], detail: SpeedSample[]): SpeedSample[] {
  if (detail.length === 0) return primary;
  const matched = new Map<SpeedSample, SpeedSample>();
  const unpaired: SpeedSample[] = [];
  for (const sample of detail) {
    const nearby = primary.filter(point => Math.abs(point.at - sample.at) <= transferPollMs / 2);
    if (nearby.some(point => point.speed !== null)) continue;

    // Use the closest missing slot once. Isolated detail responses still have their own timestamp.
    const missing = nearby.reduce<SpeedSample | undefined>((closest, point) =>
      !closest || Math.abs(point.at - sample.at) < Math.abs(closest.at - sample.at) ? point : closest, undefined);
    if (!missing) {
      unpaired.push(sample);
      continue;
    }
    const current = matched.get(missing);
    if (!current || Math.abs(missing.at - sample.at) <= Math.abs(missing.at - current.at)) matched.set(missing, sample);
  }
  return [...primary.map(sample => matched.get(sample) ?? sample), ...unpaired].sort((left, right) => left.at - right.at);
}

interface Gap { start: number; end: number }
export type MeasuredSpeed = SpeedSample & { speed: number };

/** Split the last 30 seconds at missing observations, including a stalled or suspended poll. */
export function transferSpeedWindow(task: TaskHistory | undefined, now: number, detail: SpeedSample[] = []) {
  const start = now - speedWindowMs;
  const history = combineSpeedSamples(task?.samples ?? [], detail);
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
  const lastValue = [...history].reverse().find(point => point.at <= now && point.speed !== null);
  return { points, segments, gaps, current, start, lastValue };
}

/** Add one PikPak total per list observation. Never count a queued task, another source or an absent poll. */
export function observePikSpeed(previous: SpeedSample[], response: CloudTransfers | null, at: number) {
  if (response && !response.pikpak && !response.errors?.pikpak) return [];
  const tasks = response?.items.filter(task => task.provider === 'pikpak' && task.status === 'running') ?? [];
  const missing = !response || response.errors?.pikpak || !tasks.length ||
    tasks.some(task => observedSpeed(task.speed) === null && (task.running_files?.length ?? 1) > 0);
  if (missing && !previous.length) return previous;
  return appendSample(previous, {
    at, speed: missing ? null : tasks.reduce((total, task) => total + (observedSpeed(task.speed) ?? 0), 0),
    estimated: tasks.some(task => task.speed_estimated),
  });
}
