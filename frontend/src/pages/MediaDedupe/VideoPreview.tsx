import { useLayoutEffect, useRef, useState } from 'react';
import { Check, Pause, Play } from 'lucide-react';

import { useReviewCover } from '../../components/ui/MediaThumbnail';
import type { Entry, Group } from '../../api/mediaDedupe';
import { versionLetter } from './reviewModel';
import { onPreviewVisibility, useVideoSource } from './videoSource';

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

/** An independent layer stays visible while WebKit replaces its own poster with the video surface. */
function VideoCover({ cover }: { cover: ReturnType<typeof useReviewCover> }) {
  return <div className="md-video-cover">
    {cover.image ? <img src={cover.image} alt="" draggable={false} onError={cover.onError} />
      : cover.failed ? <button type="button" onClick={cover.retry}>重新加载封面</button>
      : <span role="status">封面加载中</span>}
  </div>;
}

/** Keep native controls once the first frame is visible. Start the source in the user gesture. */
export function SingleVideo({ url, entry }: { url: string; entry: Entry }) {
  const [error, setError] = useState('');
  const [opening, setOpening] = useState(false);
  const generation = useRef(0);
  const cover = useReviewCover(entry.thumbnail_url);
  const track = useVideoSource(url, fail);
  function fail(message = '') {
    generation.current++;
    track.release();
    setOpening(false);
    setError(message);
  }
  async function play() {
    const video = track.attach();
    if (!video) return;
    const token = ++generation.current;
    setError('');
    setOpening(true);
    track.watch();
    try {
      await video.play();
    } catch {
      if (token === generation.current) fail('无法播放，请检查文件或浏览器的格式支持。');
    }
  }
  useLayoutEffect(() => {
    const detach = onPreviewVisibility(() => fail());
    return () => { generation.current++; detach(); };
  }, [url]);
  return <>
    <div className="md-new-video" style={{ aspectRatio: entry.dimensions.replace('×', '/') }}>
      <video ref={track.ref} controls playsInline preload="none" poster={cover.image || undefined}
        aria-label={entry.motion_name || entry.name} tabIndex={track.hasFrame ? 0 : -1}
        onPlay={track.watch} onPlaying={track.progress} onWaiting={track.watch}
        onSeeking={track.watch} onSeeked={track.progress} onPause={() => { track.clear(); track.reveal(); }}
        onLoadedData={track.progress} onCanPlay={track.reveal} onTimeUpdate={track.checkFrames}
        onError={({ currentTarget }) => {
          if (track.current(currentTarget)) fail('无法读取视频，请检查文件或浏览器的格式支持。');
        }} />
      {!track.hasFrame && <VideoCover cover={cover} />}
      {!track.hasFrame && !error && <button className="md-start-video" aria-label={opening ? '取消加载' : '播放视频'}
        type="button" onClick={() => opening ? fail() : play()}>
        {opening ? <Pause size={19} /> : <Play size={19} />}
      </button>}
    </div>
    {error && <p role="alert" className="md-note is-warn">
      {error}<button onClick={play}>重新加载</button>
    </p>}
  </>;
}

interface VideoProps {
  group: Group;
  focus: number;
  setFocus?: (index: number) => void;
}

export function VideoPreview(props: VideoProps) {
  const { group, focus } = props;
  const [align, setAlign] = useState(true);
  // Both tracks are replaced together, including when focus changes from the versions table.
  const key = JSON.stringify([group.id, group.versions[0].id, group.versions[focus].id]);
  return <VideoPair key={key} {...props} align={align} setAlign={setAlign} />;
}

function VideoPair({ group, focus, setFocus, align, setAlign }: VideoProps & {
  align: boolean; setAlign: (next: boolean) => void;
}) {
  const first = group.versions[0];
  const second = group.versions[focus];
  const src = (entry: Entry) => group.kind === 'live' ? entry.motion_url : entry.preview_url;
  const offset = align ? second.offset : 0;
  const unavailable = !src(first) || !src(second);
  const [durations, setDurations] = useState([first.duration ?? 0, second.duration ?? 0]);
  const { start, end, clamp } = timeline(durations[0], durations[1], offset);
  const ready = durations.every(duration => duration > 0);
  const playable = ready && end > start;
  const [position, setPosition] = useState(() => playable && end < 1.6 ? (start + end) / 2 : Math.max(start, 1.6));
  const cursor = useRef(position);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const seekTimer = useRef<ReturnType<typeof setTimeout>>();
  const lastCorrection = useRef(0);
  const left = useVideoSource(src(first), stop);
  const right = useVideoSource(src(second), stop);
  const tracks = [left, right];
  const covers = [useReviewCover(first.thumbnail_url), useReviewCover(second.thumbnail_url)];

  function move(time: number) {
    cursor.current = time;
    setPosition(time);
  }

  function cancelSeek() {
    clearTimeout(seekTimer.current);
    seekTimer.current = undefined;
  }

  function stop(message = '') {
    generation.current++;
    cancelSeek();
    tracks.forEach(track => track.release());
    setPlaying(false);
    setError(message);
  }

  function pause() {
    cancelSeek();
    generation.current++;
    tracks.forEach(track => {
      track.clear();
      track.ref.current?.pause();
      track.reveal();
    });
    setPlaying(false);
  }

  useLayoutEffect(() => {
    const detach = onPreviewVisibility(() => stop());
    return () => {
      generation.current++;
      cancelSeek();
      detach();
    };
  }, []);

  /** Seek only after metadata arrives. Reassigning an unchanged time can start another Range. */
  function positionTrack(video: HTMLVideoElement, index: number, delta = offset) {
    if (video.readyState < 1) return;
    const target = Math.max(0, Math.min(video.duration, cursor.current - (index ? delta : 0)));
    if (Math.abs(video.currentTime - target) < .02) return;
    video.currentTime = target;
    tracks[index].watch();
  }

  function open(index: number) {
    const video = tracks[index].attach();
    if (!video) throw new Error('预览不可用');
    if (video.readyState < 1) tracks[index].watch();
    else positionTrack(video, index);
    return video;
  }

  function commitSeek() {
    if (seekTimer.current === undefined) return;
    cancelSeek();
    setError('');
    try {
      tracks.forEach((_, i) => open(i));
    } catch {
      stop('无法定位视频，请重新播放。');
    }
  }

  function drag(time: number) {
    move(clamp(time));
    cancelSeek();
    seekTimer.current = setTimeout(commitSeek, 180);
  }

  async function toggle() {
    if (playing) return pause();
    if (unavailable || (ready && !playable)) return;
    cancelSeek();
    if (playable && cursor.current >= end - .03) move(start);
    const token = ++generation.current;
    setError('');
    setPlaying(true);
    try {
      // iOS needs both play() calls in the gesture itself, before any await or effect.
      const players = [open(0), open(1)];
      tracks.forEach(track => track.watch());
      await Promise.all(players.map(video => video.play()));
    } catch {
      if (token === generation.current) stop('无法同步播放，请检查文件或浏览器的格式支持。');
    }
  }

  function toggleAlign() {
    cancelSeek();
    pause();
    const delta = align ? 0 : second.offset;
    const next = timeline(durations[0], durations[1], delta);
    setAlign(!align);
    if (!ready || next.start >= next.end) return;
    move(next.clamp(cursor.current));
    tracks.forEach((track, i) => {
      const video = track.ref.current;
      if (video && track.current(video)) positionTrack(video, i, delta);
    });
  }

  /** Use native progress events, avoiding a new correction on every animation frame. */
  function sync() {
    const master = left.ref.current;
    const other = right.ref.current;
    if (!playing || !master || !other || master.paused || master.seeking || seekTimer.current !== undefined) return;
    if (master.currentTime >= end && playable) {
      pause();
      move(end);
      return;
    }
    move(master.currentTime);
    if (other.paused || other.seeking || master.readyState < 3 || other.readyState < 3) return;
    const now = performance.now();
    if (now - lastCorrection.current >= 600 && Math.abs(other.currentTime + offset - master.currentTime) > .08) {
      lastCorrection.current = now;
      positionTrack(other, 1);
    }
  }

  return <div className="md-preview md-video">
    <div className="md-photo-bar">
      {setFocus ? <div className="md-options" role="group" aria-label="视频对比版本">
        {group.versions.slice(1).map((entry, i) => <button key={entry.id} aria-pressed={focus === i + 1}
          onClick={() => setFocus(i + 1)}>{versionLetter(group, 0)} 对比 {versionLetter(group, i + 1)}</button>)}
      </div> : <span className="md-video-pair-caption">同步对比</span>}
      <button className="md-align" aria-pressed={align} onClick={toggleAlign}>
        <span className="md-tick">{align && <Check size={12} />}</span>
        {offset ? '已对齐 ' + Math.abs(offset).toFixed(2) + ' 秒' : '自动对齐'}
      </button>
    </div>
    <div className="md-video-row">
      {[first, second].map((entry, i) => <div className="md-frame" key={entry.id}>
        <video ref={tracks[i].ref} aria-label={entry.motion_name || entry.name}
          playsInline muted preload="none" poster={covers[i].image || undefined}
          onLoadedMetadata={({ currentTarget: video }) => {
            if (!tracks[i].current(video)) return;
            const length = video.duration;
            if (!Number.isFinite(length) || length <= 0) return stop('无法读取视频时长。');
            setDurations(previous => previous.map((old, j) => i === j ? length : old));
            if (seekTimer.current === undefined) positionTrack(video, i);
          }}
          onWaiting={tracks[i].watch}
          onPlaying={tracks[i].progress}
          onSeeked={tracks[i].progress}
          onLoadedData={tracks[i].progress}
          onCanPlay={tracks[i].reveal}
          onTimeUpdate={() => { tracks[i].checkFrames(); if (i === 0) sync(); }}
          onEnded={({ currentTarget }) => {
            if (tracks[i].current(currentTarget)) { pause(); move(end); }
          }}
          onError={({ currentTarget }) => {
            if (tracks[i].current(currentTarget)) stop('无法读取 ' + entry.name + '，文件可能已变化或浏览器不支持此格式。');
          }} />
        {!tracks[i].hasFrame && <VideoCover cover={covers[i]} />}
        <span className="md-frame-tag">{versionLetter(group, i ? focus : 0)}</span>
      </div>)}
    </div>
    <div className="md-playbar">
      <button aria-label={playing ? '暂停播放' : '同步播放'} onClick={toggle} disabled={(ready && !playable) || unavailable}>
        {playing ? <Pause size={16} /> : <Play size={16} />}
      </button>
      <time>{stamp(clamp(position))}</time>
      <input aria-label="同步播放进度" type="range" min={start} max={Math.max(start, end)} step=".01"
        disabled={!playable || unavailable} value={clamp(position)} onPointerUp={commitSeek}
        onKeyUp={commitSeek} onBlur={commitSeek} onChange={event => drag(event.target.valueAsNumber)} />
      <time>{stamp(end)}</time>
    </div>
    {(error || unavailable || (ready && !playable)) && <p role="alert" className="md-note is-warn">
      {error || (unavailable ? '配对视频暂时无法预览。' : '两个时间轴没有重叠，可以关闭自动对齐后查看。')}
    </p>}
  </div>;
}
