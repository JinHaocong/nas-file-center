import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

interface ReadingPosition { list: number; pane: number; document: number }
interface DirectoryArrival {
  locationKey: string;
  direction: 'in' | 'out' | 'across';
  child?: string;
}

const positions = new Map<string, ReadingPosition>();

/** Identify the visible first child, including under /, without matching sibling name prefixes. */
function childUnder(parent: string, descendant: string) {
  const prefix = parent.endsWith('/') ? parent : parent + '/';
  if (!descendant.startsWith(prefix)) return undefined;
  const name = descendant.slice(prefix.length).split('/')[0];
  return name ? prefix + name : undefined;
}

/** Keep positions in this tab only and separate accounts, layouts, and exact folder URLs. */
function rememberPosition(key: string, position: ReadingPosition) {
  positions.delete(key);
  positions.set(key, position);
  if (positions.size <= 100) return;
  const oldest = positions.keys().next().value;
  if (oldest !== undefined) positions.delete(oldest);
}

/** Restore the inner desktop list or the outer phone/tablet reading position after the files arrive. */
export function useFileWorkspacePosition(list: RefObject<HTMLDivElement>, ready: boolean,
  desktop: boolean, userId: string | number | null, directory: string | undefined) {
  const { pathname, search, state, key } = useLocation();
  const navigationType = useNavigationType();
  const href = pathname + search;
  const resume = state?.restoreFileWorkspace === true;
  const listParams = new URLSearchParams(search);
  listParams.delete('selected');
  const listKey = JSON.stringify([userId, desktop, pathname, listParams.toString()]);
  const [visit, setVisit] = useState<{
    directory?: string; userId: typeof userId; arrival?: DirectoryArrival;
  }>({ directory, userId });
  if (directory && (visit.directory !== directory || visit.userId !== userId)) {
    const from = visit.userId === userId ? visit.directory : undefined;
    const child = from && childUnder(directory, from);
    setVisit({ directory, userId, arrival: from ? {
      locationKey: key, child, direction: child ? 'out' : childUnder(from, directory) ? 'in' : 'across',
    } : undefined });
  }
  const arrival = ready && visit.arrival?.locationKey === key ? visit.arrival : undefined;
  const departures = useRef(new Map<string, string>());
  const previousList = useRef<string>();
  /** Carry a keyboard/touch return selection into tools even if the older history URL omitted it. */
  function workspaceHref(selected?: string) {
    if (!selected) return href;
    const next = new URLSearchParams(search);
    next.set('selected', selected);
    return `${pathname}?${next}`;
  }
  const savePosition = useCallback(() => {
    const element = list.current;
    if (!ready || !element) return;
    rememberPosition(listKey, { list: element.scrollTop,
      pane: desktop ? 0 : element.closest('main')?.scrollTop ?? 0,
      document: desktop ? 0 : window.scrollY });
  }, [desktop, list, listKey, ready]);

  /** Reuse the exact parent listing which showed this child, including its filter and page. */
  function paramsForDirectory(path: string, listedChild: boolean) {
    if (directory && listedChild) {
      const trace = JSON.stringify([userId, directory, path]);
      departures.current.delete(trace);
      departures.current.set(trace, search);
      const oldest = departures.current.keys().next().value;
      if (departures.current.size > 100 && oldest !== undefined) departures.current.delete(oldest);
    }
    const child = directory && childUnder(path, directory);
    const previous = child ? departures.current.get(JSON.stringify([userId, path, child])) : undefined;
    const next = new URLSearchParams(previous ?? search);
    if (previous === undefined) {
      next.set('directory', path);
      next.delete('search');
      next.delete('page');
    }
    if (child) next.set('selected', child);
    else next.delete('selected');
    return next;
  }

  useLayoutEffect(() => {
    const element = list.current;
    if (!ready || !element) return;
    const saved = (resume || arrival?.child || navigationType === 'POP') ? positions.get(listKey) : undefined;
    const listChanged = previousList.current !== undefined && previousList.current !== listKey;
    previousList.current = listKey;
    if (desktop) {
      if (saved || listChanged) element.scrollTop = saved?.list ?? 0;
      savePosition();
      return;
    }

    const pane = element.closest('main');
    // The shell handles outer scrolling on a route change. Apply the specific
    // folder position afterward, including when a return link pushes history.
    let frame: number | undefined;
    if (saved) {
      frame = window.requestAnimationFrame(() => {
        element.scrollTop = saved.list;
        if (pane) pane.scrollTop = saved.pane;
        window.scrollTo({ top: saved.document, behavior: 'instant' });
        savePosition();
      });
    } else {
      if (listChanged) element.scrollTop = 0;
      savePosition();
    }
    pane?.addEventListener('scroll', savePosition, { passive: true });
    window.addEventListener('scroll', savePosition, { passive: true });
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      pane?.removeEventListener('scroll', savePosition);
      window.removeEventListener('scroll', savePosition);
    };
  }, [arrival, desktop, key, list, listKey, navigationType, ready, resume, savePosition]);

  return { workspaceHref, resumed: ready && resume && positions.has(listKey), savePosition,
    arrival, paramsForDirectory };
}
