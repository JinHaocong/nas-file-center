import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

import type { TaskItem } from '../../types/task';

const COMPLETION_HOLD_MS = 650;
const MOVING_ELEMENTS = '[data-task-row], [data-task-history-heading]';

interface HandoffState {
  context: string | null;
  items: TaskItem[];
  liveIds: string[];
  finishing: Map<string, number>;
  arrivedIds: string[];
  lastArrivalId?: string;
}

interface HandoffFrame {
  context: string | null;
  tops: Map<string, number>;
  focusedTaskId?: string;
  arrivals: string[];
}

/** Classify a completion only when the same live task is returned by the same list query. */
function updateHandoff(previous: HandoffState, context: string | null, items: TaskItem[]): HandoffState {
  const sameView = context !== null && previous.context === context;
  const byId = new Map(items.map(task => [String(task.id), task.status]));
  const liveIds = new Set<string>();
  const finishing = new Map<string, number>();

  if (sameView) {
    for (const id of previous.liveIds) {
      const status = byId.get(id);
      if (status === 'completed') finishing.set(id, previous.finishing.get(id) ?? Date.now() + COMPLETION_HOLD_MS);
      if (status === 'running' || status === 'completed') liveIds.add(id);
    }
  }
  for (const [id, status] of byId) if (status === 'running') liveIds.add(id);

  const lastArrivalId = sameView && previous.lastArrivalId && byId.has(previous.lastArrivalId)
    ? previous.lastArrivalId : undefined;
  return { context, items, liveIds: [...liveIds], finishing, arrivedIds: [], lastArrivalId };
}

/** Stage completed cards in the mobile live group and animate the move into recent records. */
export function useTaskCompletionHandoff(workspace: RefObject<HTMLDivElement>, context: string | null, items: TaskItem[]) {
  const [state, setState] = useState<HandoffState>(() => updateHandoff({
    context: null, items: [], liveIds: [], finishing: new Map(), arrivedIds: [],
  }, context, items));
  const nextFrame = useRef<HandoffFrame>();

  // Reconcile before committing the new rows so the completed card keeps its live DOM node.
  if (state.context !== context || state.items !== items) setState(updateHandoff(state, context, items));

  useLayoutEffect(() => {
    const frame = nextFrame.current;
    nextFrame.current = undefined;
    if (!frame || frame.context !== state.context || frame.arrivals.some(id => !state.arrivedIds.includes(id))) return;

    for (const element of workspace.current?.querySelectorAll<HTMLElement>(MOVING_ELEMENTS) ?? []) {
      const id = element.dataset.taskRow;
      if (id && id === frame.focusedTaskId && document.activeElement === document.body) {
        element.querySelector<HTMLElement>('[data-task-detail]')?.focus({ preventScroll: true });
      }
      const oldTop = frame.tops.get(id ?? 'header');
      if (oldTop === undefined) continue;
      const newTop = element.getBoundingClientRect().top;
      const offset = oldTop - newTop;
      if (Math.abs(offset) < 1 || (oldTop < -200 && newTop < -200) ||
        Math.min(oldTop, newTop) > window.innerHeight + 100) continue;
      element.animate?.([{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }],
        { duration: 280, easing: 'cubic-bezier(.22, .7, .28, 1)' });
    }
  }, [state, workspace]);

  useLayoutEffect(() => {
    if (!state.finishing.size) return;
    const due = Math.min(...state.finishing.values());
    const timer = window.setTimeout(() => {
      const now = Math.max(due, Date.now());
      const arrivals = state.items.map(task => String(task.id)).filter(id => (state.finishing.get(id) ?? Infinity) <= now);
      const movingIds = new Set(arrivals);
      const tops = new Map<string, number>();
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        for (const element of workspace.current?.querySelectorAll<HTMLElement>(MOVING_ELEMENTS) ?? []) {
          tops.set(element.dataset.taskRow ?? 'header', element.getBoundingClientRect().top);
        }
      }
      const focusedId = document.activeElement?.closest<HTMLElement>('[data-task-row]')?.dataset.taskRow;
      nextFrame.current = { context: state.context, tops, arrivals,
        focusedTaskId: focusedId && movingIds.has(focusedId) ? focusedId : undefined };
      setState(current => current !== state ? current : {
        ...current,
        liveIds: current.liveIds.filter(id => !movingIds.has(id)),
        finishing: new Map([...current.finishing].filter(([id]) => !movingIds.has(id))),
        arrivedIds: [...arrivals, ...current.arrivedIds],
        lastArrivalId: arrivals[0],
      });
    }, Math.max(0, due - Date.now()));
    return () => window.clearTimeout(timer);
  }, [state, workspace]);

  return state;
}
