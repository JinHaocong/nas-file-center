import { useEffect, useRef, useState } from 'react';
import { Check, Pause, Play } from 'lucide-react';

import type { Entry, Group } from '../../api/mediaDedupe';
import { letter } from './reviewModel';

export function stamp(seconds: number) {
  const ticks = Math.max(0, Math.round(seconds * 100));
  const minutes = Math.floor(ticks / 6000);
  const fraction = ((ticks % 6000) / 100).toFixed(2).padStart(5, '0');
  return minutes < 60 ? String(minutes).padStart(2, '0') + ':' + fraction :
    Math.floor(minutes / 60) + ':' + String(minutes % 60).padStart(2, '0') + ':' + fraction;
}

/** The slider is on version A's timeline. Only instants present on both tracks can be played. */
export function timeline(left: number, right: number, offset: number) {
  const start = Math.max(0, offset);
  const end = Math.min(left, right + offset);
  return { start, end, clamp: (time: number) => Math.max(start, Math.min(end, time)) };
}

interface VideoProps {
  group: Group;
  focus: number;
  setFocus: (index: number) => void;
}

export function VideoPreview({ group, focus, setFocus }: VideoProps) {
  const [align, setAlign] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');
  const [position, setPosition] = useState(1.6);
  const [durations, setDurations] = useState<Record<string, number>>({});
  const tracks = useRef<Array<HTMLVideoElement | null>>([]);
  const generation = useRef(0);
  const first = group.versions[0];
  const second = group.versions[focus];
  const offset = align ? second.offset : 0;
  const duration = (entry: Entry) => durations[entry.id] ?? entry.duration ?? 0;
  const src = (entry: Entry) => group.kind === 'live' ? entry.motion_url : entry.preview_url;
  const { start, end, clamp } = timeline(duration(first), duration(second), offset);
  const ready = durations[first.id] > 0 && durations[second.id] > 0;
  const playable = ready && end > start;
  const unavailable = !src(first) || !src(second);

  function seek(time: number) {
    const next = clamp(time);
    setPosition(next);
    tracks.current.forEach((track, i) => {
      if (track && track.readyState >= 1) track.currentTime = next - (i ? offset : 0);
    });
  }

  function pause() {
    generation.current++;
    tracks.current.forEach(track => track?.pause());
    setPlaying(false);
  }

  async function toggle() {
    if (playing) return pause();
    if (!playable) return;
    const token = ++generation.current;
    if (position >= end - 0.03) seek(start);
    setPlaying(true);
    setError('');
    try {
      await Promise.all(tracks.current.map(track => track?.play()));
    } catch {
      if (token === generation.current) {
        pause();
        setError('无法同步播放，请检查文件或浏览器的格式支持。');
      }
    }
  }

  useEffect(() => {
    pause();
    if (playable) seek(position > end && position === 1.6 ? (start + end) / 2 : position);
    return () => { generation.current++; };
  }, [focus, align, playable, start, end]);

  useEffect(() => { setError(''); }, [focus]);

  useEffect(() => {
    if (!playing) return;
    let frame: number;
    function sync() {
      const [master, other] = tracks.current;
      if (!master || !other) return;
      if (master.currentTime >= end || master.ended || other.ended) {
        pause();
        seek(end);
        return;
      }
      if (!master.seeking && !other.seeking && !master.paused && !other.paused) {
        const expected = Math.max(0, master.currentTime - offset);
        if (Math.abs(other.currentTime - expected) > .065) other.currentTime = expected;
        setPosition(master.currentTime);
      }
      frame = requestAnimationFrame(sync);
    }
    frame = requestAnimationFrame(sync);
    return () => cancelAnimationFrame(frame);
  }, [playing, end, offset]);

  return <div className="md-preview md-video">
    <div className="md-photo-bar">
      <div className="md-options" role="group" aria-label="视频对比版本">
        {group.versions.slice(1).map((entry, i) => <button key={entry.id} aria-pressed={focus === i + 1}
          onClick={() => { pause(); setError(''); setFocus(i + 1); }}>A 对比 {letter(i + 1)}</button>)}
      </div>
      <button className="md-align" aria-pressed={align} onClick={() => setAlign(!align)}>
        <span className="md-tick">{align && <Check size={12} />}</span>
        {offset ? '已对齐 ' + Math.abs(offset).toFixed(2) + ' 秒' : '自动对齐'}
      </button>
    </div>
    <div className="md-video-row">
      {[first, second].map((entry, i) => <div className="md-frame" key={entry.id}>
        <video ref={track => { tracks.current[i] = track; }} src={src(entry) || undefined}
          aria-label={entry.motion_name || entry.name} playsInline muted preload="auto" poster={entry.thumbnail_url}
          onLoadedMetadata={event => {
            const length = event.currentTarget.duration;
            if (Number.isFinite(length) && length > 0) {
              // Switching back to a cached duration still creates a fresh video element.
              event.currentTarget.currentTime = Math.min(length, Math.max(0, position - (i ? offset : 0)));
              setDurations(previous => ({ ...previous, [entry.id]: length }));
            } else setError('无法读取视频时长。');
          }}
          onEnded={() => { pause(); setPosition(end); }}
          onError={() => { pause(); setError('无法读取 ' + entry.name + '，文件可能已变化或浏览器不支持此格式。'); }} />
        <span className="md-frame-tag">{letter(i ? focus : 0)}</span>
      </div>)}
    </div>
    <div className="md-playbar">
      <button aria-label={playing ? '暂停播放' : '同步播放'} onClick={toggle} disabled={!playable || unavailable}>
        {playing ? <Pause size={16} fill="currentColor" /> : <Play size={16} fill="currentColor" />}
      </button>
      <time>{stamp(clamp(position))}</time>
      <input aria-label="同步播放进度" type="range" min={start} max={Math.max(start, end)} step=".01"
        disabled={!playable || unavailable} value={clamp(position)} onChange={event => seek(event.target.valueAsNumber)} />
      <time>{stamp(end)}</time>
    </div>
    {(error || unavailable || (ready && !playable)) && <p role="alert" className="md-note is-warn">
      {error || (unavailable ? '配对视频暂时无法预览。' : '两个时间轴没有重叠，可以关闭自动对齐后查看。')}
    </p>}
  </div>;
}
