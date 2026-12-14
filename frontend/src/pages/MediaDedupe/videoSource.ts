import { useLayoutEffect, useRef, useState } from 'react';

const WAIT_LIMIT = 15_000;

/** Removing src followed by load aborts the browser's pending range requests, unlike pause alone. */
function unload(video: HTMLVideoElement | null) {
  if (!video?.hasAttribute('src')) return;
  video.pause();
  video.removeAttribute('src');
  video.load();
}

export function onPreviewVisibility(hide: () => void, show?: () => void) {
  function change() {
    if (document.hidden) hide();
    else show?.();
  }
  if (typeof document !== 'undefined') document.addEventListener?.('visibilitychange', change);
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', hide);
    if (show) window.addEventListener('pageshow', show);
  }
  return () => {
    if (typeof document !== 'undefined') document.removeEventListener?.('visibilitychange', change);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', hide);
      if (show) window.removeEventListener('pageshow', show);
    }
  };
}

/** Each player owns its timeout. Progress on A must not keep a stalled B alive. */
export function useVideoSource(url: string | null, onFailure: (message: string) => void) {
  const ref = useRef<HTMLVideoElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const [hasFrame, setHasFrame] = useState(false);
  const painted = useRef(false);
  const pendingFrame = useRef<() => void>();
  function cancelFrame() {
    pendingFrame.current?.();
    pendingFrame.current = undefined;
  }
  function present(video: HTMLVideoElement) {
    if (!current(video) || video.seeking || video.readyState < 2) return;
    painted.current = true;
    setHasFrame(true);
  }
  /** A browser may throttle compositor callbacks while an opaque cover is on top. */
  function checkFrames() {
    const video = ref.current;
    if (painted.current || !video || !current(video) || video.seeking || video.readyState < 2) return;
    const quality = video.getVideoPlaybackQuality?.();
    if (quality && quality.totalVideoFrames > quality.droppedVideoFrames) {
      cancelFrame();
      present(video);
    } else if (!pendingFrame.current) reveal();
  }
  /** Metadata and play() can arrive before iOS actually displays the requested frame. */
  function reveal() {
    const video = ref.current;
    if (!video || !current(video) || painted.current || video.seeking || video.readyState < 2) return;
    if (pendingFrame.current) {
      if (!video.paused) return;
      // A paused seek may never request a new compositor callback.
      cancelFrame();
    }
    let cancelled = false;
    const confirm = () => {
      if (cancelled) return;
      pendingFrame.current = undefined;
      present(video);
    };
    if (!video.paused && typeof video.requestVideoFrameCallback === 'function') {
      const handle = video.requestVideoFrameCallback(confirm);
      pendingFrame.current = () => { cancelled = true; video.cancelVideoFrameCallback?.(handle); };
    } else if (typeof requestAnimationFrame === 'function') {
      let handle = requestAnimationFrame(() => { if (!cancelled) handle = requestAnimationFrame(confirm); });
      pendingFrame.current = () => { cancelled = true; cancelAnimationFrame(handle); };
    } else confirm();
  }
  function clear() {
    clearTimeout(timer.current);
    timer.current = undefined;
  }
  function release(video = ref.current) {
    clear();
    cancelFrame();
    painted.current = false;
    setHasFrame(false);
    unload(video);
  }
  function watch() {
    const video = ref.current;
    if (!video?.hasAttribute('src') || timer.current !== undefined) return;
    const time = video.currentTime;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      if (!current(video)) return;
      // Some mobile players deliver no waiting event when a range request stalls.
      if (!video.paused && video.currentTime !== time) watch();
      else onFailure('视频加载超时，请重新播放。');
    }, WAIT_LIMIT);
  }
  function progress() {
    clear();
    reveal();
    if (ref.current && !ref.current.paused) watch();
  }
  function attach() {
    const video = ref.current;
    if (!url || !video) return null;
    if (!video.hasAttribute('src')) {
      video.preload = 'metadata';
      video.src = url;
    }
    return video;
  }
  function current(video: HTMLVideoElement) {
    return video === ref.current && video.hasAttribute('src');
  }

  useLayoutEffect(() => {
    // React may have detached the refs before the passive cleanup runs.
    const node = ref.current;
    return () => release(node);
  }, [url]);

  return { ref, attach, current, watch, progress, clear, release, reveal, hasFrame, checkFrames };
}
