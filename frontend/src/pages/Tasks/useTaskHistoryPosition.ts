import { useLayoutEffect, type RefObject } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

interface ListPosition { taskId: string; pane: number; document: number }

const positions = new Map<string, ListPosition>();

/** Keep the origin list entry addressable when its detail links lead to another workspace. */
export function useTaskHistoryPosition(workspace: RefObject<HTMLDivElement>, ready: boolean,
  accountId: string | number | undefined, selectedTaskId: string | null) {
  const { key, state } = useLocation();
  const navigationType = useNavigationType();
  const listEntryKey = selectedTaskId && typeof state?.taskListKey === 'string' ? state.taskListKey : key;
  const positionKey = JSON.stringify([accountId ?? null, listEntryKey]);

  /** Pair a selected task with the reading position underneath its detail drawer. */
  function rememberTask(taskId: string) {
    const previous = selectedTaskId ? positions.get(positionKey) : undefined;
    const pane = workspace.current?.closest('main');
    if (!pane && !previous) return;
    positions.delete(positionKey);
    positions.set(positionKey, { taskId, pane: previous?.pane ?? pane?.scrollTop ?? 0,
      document: previous?.document ?? window.scrollY });
    const oldest = positions.keys().next().value;
    if (positions.size > 100 && oldest !== undefined) positions.delete(oldest);
  }

  useLayoutEffect(() => {
    const saved = positions.get(positionKey);
    const pane = workspace.current?.closest('main');
    if (!ready || !saved || !pane) return;

    let frame: number | undefined;
    if (navigationType === 'POP') {
      // The shell can reset its viewport as a route changes. Restore when this list is ready to paint.
      frame = window.requestAnimationFrame(() => {
        pane.scrollTop = saved.pane;
        if (window.scrollY !== saved.document) window.scrollTo({ top: saved.document, behavior: 'instant' });
        frame = undefined;
      });
    }

    const saveScroll = () => {
      if (frame !== undefined) return;
      saved.pane = pane.scrollTop;
      saved.document = window.scrollY;
    };

    if (!selectedTaskId) {
      pane.addEventListener('scroll', saveScroll, { passive: true });
      window.addEventListener('scroll', saveScroll, { passive: true });
    }
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      pane.removeEventListener('scroll', saveScroll);
      window.removeEventListener('scroll', saveScroll);
    };
  }, [key, navigationType, positionKey, ready, selectedTaskId, workspace]);

  return { listEntryKey, rememberTask, selectedRowId: selectedTaskId ?? positions.get(positionKey)?.taskId };
}
