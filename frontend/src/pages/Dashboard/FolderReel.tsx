import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import { filesystemApi } from '../../api/filesystem';
import { useAuth } from '../../contexts/AuthContext';
import { useDisplayPreferences } from '../../contexts/DisplayPreferencesContext';
import { usePaper } from '../../contexts/PaperContext';
import { useWorkspaceMotionEnabled } from '../../hooks/useWorkspaceMotion';
import type { User } from '../../types';

/** Share a bounded, account-scoped first page with the expanded phone inspector. */
export function useDirectorySample(path: string, account: User['id'] | null, enabled: boolean) {
  return useQuery({
    queryKey: ['filesystem', 'directory-sample', account, path],
    queryFn: ({ signal }) => filesystemApi.listDirectory(path, false, 1, 10, undefined, signal),
    enabled,
    retry: false,
    staleTime: 10_000,
    gcTime: 60_000,
    refetchOnWindowFocus: false,
  });
}

function Frames({ path, account, large, held }: { path: string; account: User['id']; large: boolean; held: boolean }) {
  const [index, setIndex] = useState(0);
  const sample = useDirectorySample(path, account, true);
  const frames =
    sample.isSuccess && sample.data.path === path
      ? sample.data.items
          .filter((item) => item.type === 'file' && mediaThumbnailKind(item.path) === 'image')
          .slice(0, 4)
      : [];
  const count = frames.length;
  useEffect(() => {
    if (count < 2 || held) return;
    const timer = setInterval(() => {
      if (!document.hidden) setIndex((n) => (n + 1) % count);
    }, 1050);
    return () => clearInterval(timer);
  }, [count, held]);
  if (count < 2) return null;
  return (
    <>
      {frames.map((frame, n) => (
        <span key={frame.path} className="paper-frame" data-live={n === index || undefined}>
          <MediaThumbnail path={frame.path} kind="image" size={large ? 'cover' : 'small'} />
        </span>
      ))}
      <span className="paper-dots">
        {frames.map((frame, n) => (
          <i key={frame.path} data-live={n === index || undefined} />
        ))}
      </span>
    </>
  );
}

/** Hovering deliberately starts the request. Leaving the directory unmounts and aborts it. */
export function FolderReel({ path, large = false, held = false }: { path: string; large?: boolean; held?: boolean }) {
  const region = useRef<HTMLSpanElement>(null);
  const [active, setActive] = useState(false);
  const { user } = useAuth();
  const { motion, disconnected } = usePaper();
  const { showThumbnails } = useDisplayPreferences();
  const allowed = useWorkspaceMotionEnabled() && user != null && !disconnected && showThumbnails && motion === 'full';
  useEffect(() => {
    const target = region.current?.closest<HTMLElement>(
      large ? '.nfc-file-workspace-detail-cover' : 'button[data-workspace-entry]'
    );
    if (!allowed || !target || !window.matchMedia?.('(hover: hover) and (pointer: fine)').matches) return;
    let timer: ReturnType<typeof setTimeout>;
    function enter(event: PointerEvent) {
      if (event.pointerType === 'touch' || event.buttons || target?.matches(':disabled')) return;
      clearTimeout(timer);
      window.addEventListener('blur', leave);
      timer = setTimeout(() => setActive(true), 500);
    }
    function leave() {
      window.removeEventListener('blur', leave);
      clearTimeout(timer);
      setActive(false);
    }
    target.addEventListener('pointerenter', enter);
    target.addEventListener('pointerleave', leave);
    return () => {
      leave();
      target.removeEventListener('pointerenter', enter);
      target.removeEventListener('pointerleave', leave);
    };
  }, [allowed, large, path]);
  return (
    <span ref={region} className="paper-folder-reel" aria-hidden="true" data-large={large || undefined}>
      {/* Keep the active image's object URL alive while the enlarged cover is open. */}
      {(active || held) && allowed && user && <Frames path={path} account={user.id} large={large} held={held} />}
    </span>
  );
}
