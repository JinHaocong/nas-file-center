import { useEffect, useId, useState } from 'react';

import { rate } from './parallelPresentation';
import { speedWindowMs, transferPollMs, transferSpeedWindow, type SpeedSample } from './transferSpeedHistory';

interface Props {
  samples: SpeedSample[];
  active: boolean;
}

/** Draw the real 30-second aggregate, splitting the line across failed or stale polls. */
export function ParallelSpeed({ samples, active }: Props) {
  const gradient = useId();
  const [clock, setClock] = useState(Date.now);
  const [cursor, inspect] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const now = Math.max(clock, samples[samples.length - 1]?.at ?? 0);
  const { current, start, points, segments, gaps } = transferSpeedWindow({ provider: 'pikpak', samples }, now);
  const max = Math.max(1, ...points.map((s) => s.speed ?? 0));
  const x = (at: number) => 2 + (206 * (at - start)) / speedWindowMs;
  const y = (speed: number) => 50 - (speed * 43) / max;
  const at = Math.max(start, Math.min(now, cursor ?? now));
  const nearest = points.reduce<SpeedSample | undefined>(
    (a, b) => (!a || Math.abs(b.at - at) < Math.abs(a.at - at) ? b : a),
    undefined
  );
  const measured =
    nearest &&
    Math.abs(nearest.at - at) <= transferPollMs / 2 &&
    !gaps.some((gap) => at >= gap.start && at <= gap.end)
      ? nearest.speed
      : null;
  const ago = Math.round((now - at) / 1000);
  const caption = (ago ? ago + ' 秒前' : '现在') + ' · ' + (measured == null ? '暂无数据' : rate(measured));
  const [value, unit] = rate(active ? current?.speed : null).split(' ');
  return (
    <div className="pc-speed">
      <div title={current?.estimated ? '按已写入的数据量估算' : undefined}>
        <div className="pc-speed-name">PikPak 总速度</div>
        <div className="pc-speed-value">
          {value} <span>{unit}</span>
        </div>
      </div>
      <div className="pc-curve-wrap">
        {active && (
          <div
            className="pc-curve"
            role="slider"
            tabIndex={0}
            aria-valuemin={-30}
            aria-valuemax={0}
            aria-valuenow={-ago}
            aria-valuetext={caption}
            aria-label="最近 30 秒的下载速度"
            onPointerMove={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              inspect(start + (speedWindowMs * (e.clientX - r.left)) / r.width);
            }}
            onPointerLeave={() => inspect(null)}
            onBlur={() => inspect(null)}
            onFocus={() => inspect(now)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') inspect(null);
              const positions: Record<string, number> = {
                ArrowLeft: at - transferPollMs,
                ArrowRight: at + transferPollMs,
                Home: start,
                End: now,
              };
              if (typeof positions[e.key] === 'number') {
                e.preventDefault();
                inspect(Math.max(start, Math.min(now, positions[e.key])));
              }
            }}
          >
            <svg viewBox="0 0 212 54" preserveAspectRatio="none" aria-hidden="true">
              <defs>
                <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="currentColor" stopOpacity=".19" />
                  <stop offset="100%" stopColor="currentColor" stopOpacity=".01" />
                </linearGradient>
              </defs>
              <path d="M2 50H208 M2 29H208 M2 8H208" stroke="currentColor" strokeDasharray="2 4" opacity=".17" />
              {segments.map((segment) => {
                const last = segment[segment.length - 1];
                const line = 'M' + segment.map((p) => x(p.at) + ',' + y(p.speed)).join(' L');
                return (
                  <g key={last.at}>
                    <path
                      fill={'url(#' + gradient + ')'}
                      d={line + ' L' + x(last.at) + ',50H' + x(segment[0].at) + 'Z'}
                    />
                    <path
                      d={line}
                      vectorEffect="non-scaling-stroke"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      fill="none"
                    />
                    <circle
                      cx={x(last.at)}
                      cy={y(last.speed)}
                      r="3.3"
                      stroke="var(--studio-paper)"
                      strokeWidth="1.6"
                      fill="currentColor"
                    />
                  </g>
                );
              })}
              {cursor !== null && <path d={'M' + x(at) + ',1V50'} stroke="currentColor" strokeDasharray="2 2" />}
            </svg>
            {cursor !== null && <small>{caption}</small>}
          </div>
        )}
        <div className="pc-ct">
          <span>{active && '30 秒前'}</span>
          <span>{!active ? '暂无下载' : current ? '现在' : '等待速度数据'}</span>
        </div>
      </div>
    </div>
  );
}
