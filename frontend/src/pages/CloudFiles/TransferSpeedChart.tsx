import { useEffect, useId, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';

import { displayBytes, displaySpeed } from './presentation';
import { speedWindowMs, transferPollMs, transferSpeedWindow, type SpeedSample, type TransferSpeedHistory } from './transferSpeedHistory';

interface Props { histories: TransferSpeedHistory; taskId: string; detailSamples?: SpeedSample[] }

/** Round the chart scale to 1, 2 or 5 units while keeping displayed rates in the product's byte units. */
function scaleCeiling(maximum: number) {
  let unit = 1;
  while (maximum >= unit * 1024 && unit < 1024 ** 5) unit *= 1024;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, maximum / unit)));
  const step = [1, 2, 5, 10].find(value => value * magnitude * unit >= maximum) ?? 10;
  return step * magnitude * unit;
}

/** Keep the scale and the headline concise while preserving a real zero rate. */
function shortSpeed(bytes: number) {
  const [value, unit] = displayBytes(bytes).split(' ');
  return { value: Number(value).toLocaleString(undefined, { maximumFractionDigits: 1 }), unit };
}

/** Plot the active task's observed throughput; a missing interval interrupts the line. */
export function TransferSpeedChart({ histories, taskId, detailSamples }: Props) {
  const [clock, setClock] = useState(Date.now);
  const [inspection, setInspection] = useState<number | null>(null);
  const chartLabel = useId();
  const task = histories.get(taskId);
  const last = task?.samples[task.samples.length - 1];
  // Keep the endpoint moving even if a request is pending or the network stops responding.
  useEffect(() => {
    const interval = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  const lastDetail = detailSamples?.[detailSamples.length - 1];
  const now = Math.max(clock, last?.at ?? 0, lastDetail?.at ?? 0);
  const { segments, points, gaps, current, start, lastValue } = transferSpeedWindow(task, now, detailSamples);
  const ceiling = scaleCeiling(Math.max(2, ...points.map(point => point.speed ?? 0)));
  const x = (at: number) => 100 * (at - start) / speedWindowMs;
  const y = (speed: number) => 100 - 100 * speed / ceiling;
  const headline = current?.speed != null ? shortSpeed(current.speed) : null;
  const age = lastValue ? Math.max(0, Math.floor((now - lastValue.at) / 1000)) : null;
  const updated = current ? (age !== null && age > 2 ? `${age} 秒前更新` : '刚刚更新')
    : !lastValue ? '正在等待速度数据' : `有效采样 ${age} 秒前`;
  const inspectedAt = inspection === null ? now : Math.max(start, Math.min(now, inspection));
  const inGap = gaps.some(gap => inspectedAt >= gap.start && inspectedAt <= gap.end);
  const nearest = points.reduce<typeof last>((best, point) =>
    !best || Math.abs(inspectedAt - point.at) < Math.abs(inspectedAt - best.at) ? point : best, undefined);
  const measured = !inGap && nearest && Math.abs(nearest.at - inspectedAt) <= transferPollMs / 2 ? nearest : null;
  const secondsAgo = Math.round((now - inspectedAt) / 1000);
  const sampleLabel = measured?.speed != null ? displaySpeed(measured.speed, measured.estimated)
    : inGap ? '未取得速度数据' : '暂无数据';
  const reading = `${secondsAgo ? `${secondsAgo} 秒前` : '现在'} · ${sampleLabel}`;
  const lastRun = segments[segments.length - 1];
  const lastPoint = lastRun?.[lastRun.length - 1];

  /** Inspect the native timestamp underneath a mouse, pen or touch point. */
  function inspectPointer(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    setInspection(start + fraction * speedWindowMs);
  }

  /** Move a keyboard cursor through time even when a particular interval has no data. */
  function inspectKey(event: KeyboardEvent<HTMLDivElement>) {
    const positions: Record<string, number> = {
      ArrowLeft: inspectedAt - transferPollMs, ArrowRight: inspectedAt + transferPollMs,
      ArrowDown: inspectedAt - transferPollMs, ArrowUp: inspectedAt + transferPollMs,
      Home: start, End: now,
    };
    if (event.key === 'Escape') { setInspection(null); return; }
    const next = positions[event.key];
    if (typeof next !== 'number') return;
    event.preventDefault();
    setInspection(Math.max(start, Math.min(now, next)));
  }

  return <section className="nfc-cloud-speed-card" aria-labelledby={chartLabel}>
    <header><div><h3 id={chartLabel}>总传输速度</h3><p className="nfc-cloud-speed-headline">
      {headline?.value ?? '—'}{headline && <small>{headline.unit}/s{current?.estimated ? '（估算）' : ''}</small>}
    </p></div><p className="nfc-cloud-speed-updated">最近 30 秒<br />{updated}</p></header>
    <div className="nfc-cloud-speed-graph">
      <div className="nfc-cloud-speed-scale" aria-hidden="true">
        {[ceiling, ceiling / 2, 0].map(value => {
          const label = shortSpeed(value);
          return <span key={value}>{value ? `${label.value}${label.unit}` : '0'}</span>;
        })}
      </div>
      <div className="nfc-cloud-speed-plot" tabIndex={0} role="slider" aria-label="查看最近 30 秒的速度采样"
        aria-valuemin={-30} aria-valuemax={0} aria-valuenow={-secondsAgo} aria-valuetext={reading}
        onKeyDown={inspectKey} onFocus={() => setInspection(value => value ?? now)} onBlur={() => setInspection(null)}
        onPointerMove={inspectPointer} onPointerDown={inspectPointer}
        onPointerLeave={event => { if (event.pointerType === 'mouse') setInspection(null); }}>
        {gaps.map(gap => <i className="nfc-cloud-speed-gap" key={gap.start}
          style={{ left: `${x(gap.start)}%`, width: `${x(gap.end) - x(gap.start)}%` }} />)}
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">
          {[0, 50, 100].map(level => <line key={level} className="nfc-cloud-speed-gridline" x1="0" y1={level} x2="100" y2={level} />)}
          {segments.filter(segment => segment.length > 1).map(segment => <polyline key={segment[0].at}
            points={segment.map(point => `${x(point.at)},${y(point.speed)}`).join(' ')} />)}
        </svg>
        {segments.filter(segment => segment.length === 1).map(([point]) => <i key={point.at} className="nfc-cloud-speed-point"
          style={{ left: `${x(point.at)}%`, top: `${y(point.speed)}%` }} />)}
        {lastRun?.length > 1 && lastPoint && <i className="nfc-cloud-speed-point"
          style={{ left: `${x(lastPoint.at)}%`, top: `${y(lastPoint.speed)}%` }} />}
        {inspection !== null && <><i className="nfc-cloud-speed-cursor" style={{ left: `${x(inspectedAt)}%` }} />
          <span className="nfc-cloud-speed-tooltip" style={{ '--speed-cursor': `${x(inspectedAt)}%` } as CSSProperties}>{reading}</span></>}
      </div>
      <div aria-hidden="true" className="nfc-cloud-speed-times">{['30 秒前', '20 秒前', '10 秒前', '现在'].map(label => <span key={label}>{label}</span>)}</div>
    </div>
    <p className="nfc-cloud-speed-legend" data-visible={gaps.length > 0} aria-hidden={!gaps.length}><i />这段时间未取得速度数据</p>
  </section>;
}
