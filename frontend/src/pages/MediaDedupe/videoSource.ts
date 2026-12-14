import { useLayoutEffect, useRef } from 'react';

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
  function clear() {
    clearTimeout(timer.current);
    timer.current = undefined;
  }
  function release(video = ref.current) {
    clear();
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

  return { ref, attach, current, watch, progress, clear, release };
}
