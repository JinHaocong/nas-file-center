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
let activeRequests = 0;

/** Limit decoding requests across all lists, including a directory picker open over a page. */
function scheduleVisibleThumbnails() {
  for (const work of waiting) {
    if (activeRequests >= 2) break;
    waiting.delete(work);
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

/** Render a protected scan thumbnail without preloading an entire results page on iOS. */
function VisibleReviewThumbnail({ url }: { url: string }) {
  const { ref, image, onError } = useVisibleThumbnail<HTMLImageElement>(url);
  return <img ref={ref} src={image || undefined} alt="" decoding="async" onError={onError} />;
}

export function ReviewThumbnail({ url }: { url: string }) {
  // Offline examples and static demo assets do not go through the NAS transport.
  if (!url.startsWith('/api/media-dedupe/') || typeof IntersectionObserver === 'undefined') {
    return <img src={url} alt="" loading="lazy" />;
  }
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
export function MediaThumbnail({ path, kind, size = 'small', representativeFile, inspectorCover = false }: ThumbnailProps) {
  const { showThumbnails } = useDisplayPreferences();
  if (!showThumbnails || !path.startsWith('/') || (kind !== 'directory' && !mediaThumbnailKind(path))) {
    return <span className="nfc-media-thumbnail is-icon" aria-hidden="true"><ThumbnailIcon kind={kind} /></span>;
  }
  const cover = kind === 'directory' && representativeFile?.startsWith('/') && mediaThumbnailKind(representativeFile)
    ? representativeFile : undefined;
  const params = new URLSearchParams({ path: cover ?? path, kind: kind === 'directory' && !cover ? 'directory' : 'file' });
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
