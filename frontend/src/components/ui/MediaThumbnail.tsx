import { requestResponse } from '../../api/request';
import { useEffect, useRef, useState } from 'react';
import { useDisplayPreferences } from '../../contexts/DisplayPreferencesContext';
import { ConsoleIcon } from './ConsoleIcon';

type ThumbnailKind = 'directory' | 'image' | 'video' | 'file';
type ThumbnailSize = 'cover' | 'small';

interface ThumbnailProps {
  path: string;
  kind: ThumbnailKind;
  size?: ThumbnailSize;
  representativeFile?: string;
  /** Larger sanitized image for an explicitly opened comparison, never a list item. */
  comparison?: boolean;
  /** Give rapid file selection time to settle before fetching the inspector cover. */
  inspectorCover?: boolean;
}

const imageFile = /\.(?:jpe?g|jfif|png|webp|gif|bmp|tiff?)$/i;
const videoFile = /\.(?:mp4|m4v|mov|3gp|mkv|webm|avi|mts|m2ts|ts)$/i;
const inspectorCoverDelay = 130;

/** Match the supported server thumbnail formats and keep videos labeled as cover images. */
export function mediaThumbnailKind(path: string): 'image' | 'video' | undefined {
  if (imageFile.test(path)) return 'image';
  if (videoFile.test(path)) return 'video';
}
const waiting = new Set<() => Promise<void>>();
const urgentCovers = new Set<() => Promise<void>>();
let activeRequests = 0;

/** Limit decoding requests across all lists, including a directory picker open over a page. */
function scheduleVisibleThumbnails() {
  while (activeRequests < 2 && (urgentCovers.size || waiting.size)) {
    const queue = urgentCovers.size ? urgentCovers : waiting;
    const work = queue.values().next().value!;
    queue.delete(work);
    activeRequests++;
    void work().finally(() => {
      activeRequests--;
      scheduleVisibleThumbnails();
    });
  }
}

/** Accessible names belong to the adjacent filename or directory button. */
function ThumbnailIcon({ kind }: { kind: ThumbnailKind }) {
  return <ConsoleIcon name={kind === 'directory' ? 'folder' : 'file-text'} size={19} />;
}

/** File browsing and dedupe review share a two-request budget for visible covers. */
function useVisibleThumbnail<T extends HTMLElement>(url: string, inspectorCover = false) {
  const ref = useRef<T>(null);
  const observerRef = useRef<IntersectionObserver | null>(null);
  const [visible, setVisible] = useState(false);
  const [image, setImage] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!ref.current) return;
    if (typeof IntersectionObserver === 'undefined') {
      setFailed(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      setVisible(entry.isIntersecting);
    }, { rootMargin: '48px' });
    observerRef.current = observer;
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || failed) return;
    const controller = new AbortController();
    let objectUrl = '';
    /** Publish the blob only when the inspector can paint the decoded image. */
    async function load() {
      const deadline = setTimeout(() => {
        if (controller.signal.aborted) return;
        controller.abort();
        setFailed(true);
      }, 15_000);
      try {
        const response = await requestResponse(url, { credentials: 'same-origin', signal: controller.signal });
        if (!response.ok || !response.headers.get('content-type')?.startsWith('image/jpeg')) {
          if (!controller.signal.aborted) setFailed(true);
          return;
        }
        const data = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(data);
        if (inspectorCover) {
          const decoder = new Image();
          decoder.src = objectUrl;
          if (typeof decoder.decode === 'function') await decoder.decode();
          if (controller.signal.aborted) return;
        }
        observerRef.current?.disconnect();
        setImage(objectUrl);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        clearTimeout(deadline);
      }
    }
    /** Share the same request limit as list and grid thumbnails. */
    function enqueue() {
      waiting.add(load);
      scheduleVisibleThumbnails();
    }
    const timer = inspectorCover ? setTimeout(enqueue, inspectorCoverDelay) : undefined;
    if (!inspectorCover) enqueue();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      waiting.delete(load);
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setImage('');
    };
  }, [url, visible, failed, inspectorCover]);

  return { ref, image, failed, onError: () => setFailed(true) };
}

type CoverState = { image: string; failed: boolean };
const emptyCover: CoverState = { image: '', failed: false };
const reviewRequests = new Map<string, ReturnType<typeof reviewRequest>>();
const retryDelays = [350, 1100];

/** Keep a single request and decoded blob while one or more views need this exact URL. */
function reviewRequest(url: string) {
  const subscribers = new Map<(state: CoverState) => void, boolean>();
  let state = emptyCover;
  let attempts = 0;
  let pending: AbortController | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function publish(next: CoverState) {
    if (state.image) URL.revokeObjectURL(state.image);
    state = next;
    for (const receive of subscribers.keys()) receive(state);
  }

  function enqueue() {
    retryTimer = undefined;
    const priority = [...subscribers.values()].some(Boolean);
    (priority ? urgentCovers : waiting).add(load);
    scheduleVisibleThumbnails();
  }

  function fail(transient: boolean) {
    const delay = retryDelays[attempts - 1];
    const failed = !transient || delay === undefined;
    if (!failed) retryTimer = setTimeout(enqueue, delay);
    publish({ image: '', failed });
  }

  async function load() {
    const controller = new AbortController();
    pending = controller;
    attempts++;
    const { signal } = controller;
    let image = '';
    let transient = true;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    async function fetchImage() {
      const response = await requestResponse(url, { credentials: 'same-origin', signal });
      if (signal.aborted) return;
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/jpeg')) {
        transient = [408, 425, 429, 500, 502, 503, 504].includes(response.status);
        throw new Error('封面暂不可用');
      }
      const data = await response.blob();
      if (signal.aborted) return;
      if (!data.size) throw new Error('封面为空');
      image = URL.createObjectURL(data);
      if (typeof Image !== 'undefined') {
        const decoder = new Image();
        decoder.src = image;
        if (typeof decoder.decode === 'function') await decoder.decode();
      }
    }
    try {
      // A stalled decoder cannot observe fetch's AbortSignal. Free its queue slot independently.
      const cancelled = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([fetchImage(), cancelled]);
      if (signal.aborted) {
        if (subscribers.size) fail(true);
        return;
      }
      publish({ image, failed: false });
      image = '';
    } catch {
      if (subscribers.size) fail(transient);
    } finally {
      clearTimeout(timeout);
      if (image) URL.revokeObjectURL(image);
      pending = undefined;
    }
  }

  return {
    subscribe(receive: (state: CoverState) => void, priority: boolean) {
      subscribers.set(receive, priority);
      receive(state);
      if (subscribers.size === 1) enqueue();
      else if (priority && waiting.delete(load)) enqueue();
      return () => {
        subscribers.delete(receive);
        if (subscribers.size) return;
        reviewRequests.delete(url);
        waiting.delete(load);
        urgentCovers.delete(load);
        clearTimeout(retryTimer);
        pending?.abort();
        publish(emptyCover);
      };
    },
    retry() {
      if (!state.failed) return;
      attempts = 0;
      publish(emptyCover);
      enqueue();
    },
    broken(image: string) {
      if (image && state.image === image) fail(true);
    },
  };
}

/** Active players outrank queued list work, but share the same two decoding slots. */
export function useReviewCover(url: string, visible = true, priority = true) {
  const protectedUrl = url.startsWith('/api/media-dedupe/');
  const [result, setResult] = useState({ url, ...emptyCover });
  const state = result.url === url ? result : emptyCover;
  useEffect(() => {
    if (!visible || !protectedUrl) return;
    let task = reviewRequests.get(url);
    if (!task) {
      task = reviewRequest(url);
      reviewRequests.set(url, task);
    }
    const unsubscribe = task.subscribe(next => setResult({ url, ...next }), priority);
    return () => {
      unsubscribe();
      setResult({ url, ...emptyCover });
    };
  }, [visible, url, priority, protectedUrl]);

  // Offline examples already have a bundled image. Their URLs must bypass the NAS transport.
  const image = protectedUrl ? state.image : state.failed ? '' : url;
  function onError() {
    if (protectedUrl) reviewRequests.get(url)?.broken(image);
    else setResult({ url, image: '', failed: true });
  }
  function retry() {
    if (protectedUrl) reviewRequests.get(url)?.retry();
    else setResult({ url, ...emptyCover });
  }
  return { image, failed: state.failed, retry, onError };
}

/** The surrounding button owns selection. A failed thumbnail can be retried without selecting the row. */
function VisibleReviewThumbnail({ url }: { url: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  const cover = useReviewCover(url, visible, false);
  useEffect(() => {
    if (!ref.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '48px' });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return <span ref={ref} className="md-review-thumb">
    {cover.image ? <img src={cover.image} alt="" decoding="async" onError={cover.onError} />
      : cover.failed ? <span className="md-review-thumb-retry" title="重新加载封面"
        onClick={event => { event.stopPropagation(); cover.retry(); }}>重试</span>
      : <ConsoleIcon name="image" size={16} />}
  </span>;
}

export function ReviewThumbnail({ url }: { url: string }) {
  return <VisibleReviewThumbnail key={url} url={url} />;
}

function VisibleThumbnail({ url, kind, size, inspectorCover }: {
  url: string; kind: ThumbnailKind; size: ThumbnailSize; inspectorCover: boolean;
}) {
  const { ref, image, failed, onError } = useVisibleThumbnail<HTMLSpanElement>(url, inspectorCover);
  return (
    <span ref={ref} className={`nfc-media-thumbnail is-${size}${failed ? ' is-unavailable' : ''}`}
      data-inspector-cover={inspectorCover || undefined} aria-hidden="true">
      {image ? <img src={image} alt="" decoding="async" draggable={false} onError={onError} />
        : inspectorCover ? <>
          <ConsoleIcon name={failed ? 'image-off' : 'image'} size={27} />
          <span className="nfc-file-workspace-cover-status">
            {failed ? '封面暂不可用' : <><i />封面加载中</>}
          </span>
        </> : <ThumbnailIcon kind={kind} />}
    </span>
  );
}

/** Display a server-generated thumbnail or a compact file-type icon according to global preferences. */
export function MediaThumbnail({ path, kind, size = 'small', representativeFile, inspectorCover = false, comparison = false }: ThumbnailProps) {
  const { showThumbnails } = useDisplayPreferences();
  if (!showThumbnails || !path.startsWith('/') || (kind !== 'directory' && !mediaThumbnailKind(path))) {
    return <span className="nfc-media-thumbnail is-icon" aria-hidden="true"><ThumbnailIcon kind={kind} /></span>;
  }
  const cover = kind === 'directory' && representativeFile?.startsWith('/') && mediaThumbnailKind(representativeFile)
    ? representativeFile : undefined;
  const params = new URLSearchParams({ path: cover ?? path, kind: kind === 'directory' && !cover ? 'directory' : 'file' });
  if (comparison && kind !== 'directory' && mediaThumbnailKind(path) === 'image') params.set('size', 'compare');
  const url = '/api/media/thumbnail?' + params.toString();
  return <VisibleThumbnail key={url} url={url} kind={kind} size={size} inspectorCover={inspectorCover} />;
}

/** All thumbnail switches update the same display preference. */
export function ThumbnailSwitch({ compact = false }: { compact?: boolean }) {
  const { showThumbnails, setShowThumbnails } = useDisplayPreferences();
  return (
    <button type="button" role="switch" aria-checked={showThumbnails} aria-label="显示媒体缩略图"
      title={compact ? '显示媒体缩略图' : undefined}
      className={'nfc-thumbnail-switch' + (compact ? ' is-compact' : '')}
      onClick={() => setShowThumbnails(!showThumbnails)}>
      {compact ? <ConsoleIcon name={showThumbnails ? 'image' : 'image-off'} size={17} /> :
        <><span>显示媒体缩略图</span><span className="nfc-thumbnail-track" aria-hidden="true" /></>}
    </button>
  );
}
