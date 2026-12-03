import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';

import { getStructuredApiError } from '../../api/errors';
import { formatHeartbeatAge } from '../../utils/format';

const RECOVERY_NOTICE_MS = 4000;

type ConnectionState = 'reconnecting' | 'recovered' | null;

/** Only transport and temporary service failures can reuse a task snapshot. */
export function canKeepTaskSnapshot(error: unknown) {
  const { status } = getStructuredApiError(error);
  return status === undefined || status === 0 || status === 408 || status === 429 || status >= 500;
}

/** Tie retry and recovery feedback to a single query, even when the reader changes views. */
export function useTaskConnection(key: string | null, updatedAt: number, disconnected: boolean,
  refetch: (options: { cancelRefetch: boolean }) => Promise<unknown>) {
  const [observed, setObserved] = useState({ key, updatedAt, reconnecting: disconnected, recovered: false });
  const [manualRequest, setManualRequest] = useState<{ key: string } | null>(null);
  const inFlight = useRef<{ key: string } | null>(null);

  // Keep the snapshot marked stale while an offline request resumes and still has no response.
  const reconnecting = disconnected || (updatedAt > 0 && key === observed.key &&
    observed.reconnecting && observed.updatedAt === updatedAt);
  if (key !== observed.key || reconnecting !== observed.reconnecting) {
    setObserved({ key, updatedAt, reconnecting, recovered: key !== null && key === observed.key &&
      observed.reconnecting && !reconnecting && updatedAt > observed.updatedAt });
  }

  useEffect(() => {
    if (!observed.recovered) return;
    const timer = setTimeout(() => setObserved(current => current === observed
      ? { ...current, recovered: false } : current), RECOVERY_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [observed]);

  /** Coalesce an explicit retry with any request already polling this query. */
  function retry() {
    if (key === null || inFlight.current?.key === key) return;
    const request = { key };
    inFlight.current = request;
    setManualRequest(request);
    const finish = () => {
      if (inFlight.current === request) inFlight.current = null;
      setManualRequest(current => current === request ? null : current);
    };
    void refetch({ cancelRefetch: false }).then(finish, finish);
  }

  const state: ConnectionState = reconnecting ? 'reconnecting'
    : observed.key === key && observed.recovered ? 'recovered' : null;
  return { state, retry, retrying: manualRequest !== null && manualRequest.key === key };
}

/** Label the retained snapshot and publish one recovery notice after a successful update. */
export function TaskConnectionNotice({ state, updatedAt, detail, retrying, onRetry, returnFocus }: {
  state: ConnectionState;
  updatedAt: number;
  detail?: boolean;
  retrying: boolean;
  onRetry: () => void;
  returnFocus: () => HTMLElement | null;
}) {
  const reconnecting = state === 'reconnecting';
  const [now, setNow] = useState(Date.now);
  const retryFocused = useRef(false);
  useEffect(() => {
    if (!reconnecting) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(interval);
  }, [reconnecting]);
  useLayoutEffect(() => {
    if (reconnecting || !retryFocused.current) return;
    retryFocused.current = false;
    // When the retry action disappears, return misplaced focus without interrupting a new action.
    if (document.activeElement === document.body) returnFocus()?.focus({ preventScroll: true });
  }, [reconnecting, returnFocus]);
  if (!state) return null;

  return <div className="nfc-task-connection-notice" data-task-connection={state}>
    <ConsoleIcon name={reconnecting ? 'wifi-off' : 'check'} size={19} />
    <div className="nfc-task-connection-copy">
      <strong role="status">{reconnecting ? '连接中断，显示上次记录' : '已重新连接'}</strong>
      <p>{reconnecting
        ? `最后更新 ${formatHeartbeatAge((now - updatedAt) / 1000)} · 已保留${detail ? '任务详情和进度' : '任务列表和进度'}`
        : '刚刚更新 · 任务进度已同步'}</p>
    </div>
    {reconnecting && <ConsoleButton size="sm" loading={retrying} onClick={event => {
      retryFocused.current = document.activeElement === event.currentTarget;
      onRetry();
    }}
      onFocus={() => { retryFocused.current = true; }}
      onBlur={event => {
        if (event.relatedTarget && event.relatedTarget !== document.body) retryFocused.current = false;
      }}>重试</ConsoleButton>}
  </div>;
}
