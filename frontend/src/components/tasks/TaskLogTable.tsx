import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownToLine, ChevronRight, Logs, Pause, TriangleAlert } from 'lucide-react';
import { tasksApi } from '../../api/tasks';
import { isDemo } from '../../api/request';
import type { TaskEvent, TaskId, TaskLogLevel, TaskStatus } from '../../types/task';
import { formatDateTime } from '../../utils/format';
import { sanitizeContext } from '../../utils/sanitize';
import { useResponsive } from '../../hooks/useResponsive';
import { TASK_LOG_LEVEL_MAP } from './task_utils';
import { canKeepTaskSnapshot } from './TaskConnectionNotice';
import { TaskLogTimeline } from './TaskLogTimeline';
import { ConsoleSelect } from '../ui/ConsoleSelect';
import { ConsolePagination } from '../ui/ConsolePagination';
import { ConsoleEmpty } from '../ui/ConsoleEmpty';

interface Props {
  taskId: TaskId;
  status?: TaskStatus;
  timeline?: boolean;
  onOpenLogs?: (trigger: HTMLButtonElement) => void;
}

const levels = [
  { label: '全部级别', value: 'all' },
  { label: 'INFO', value: 'info' },
  { label: 'WARN', value: 'warning' },
  { label: 'ERROR', value: 'error' },
  { label: 'DEBUG', value: 'debug' },
];

export const TaskLogTable: React.FC<Props> = ({ taskId, status, timeline, onOpenLogs }) => {
  const { isMobile } = useResponsive();
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(timeline && isDemo() ? 12 : 50);
  const [olderPages, setOlderPages] = useState<TaskEvent[][]>([]);
  const [rejectedPage, setRejectedPage] = useState<Error>();
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const generation = useRef(0);
  const request = useRef(false);
  function resetOlder() {
    generation.current++;
    request.current = false;
    setOlderPages([]);
    setLoadingOlder(false);
    setOlderError(false);
  }
  const [level, setLevel] = useState('all');
  const [expandedRowKeys, setExpandedRowKeys] = useState<readonly TaskEvent['id'][]>([]);
  const [readAt, setReadAt] = useState<number | null>(null);
  const [warningJump, setWarningJump] = useState(0);
  const following = timeline && readAt === null;
  const active = Boolean(timeline && status && ['queued', 'running', 'paused', 'cancel_requested'].includes(status));
  const wasActive = useRef(active);

  const { data, isLoading, isError, error, refetch, isPlaceholderData, fetchStatus, isFetching } = useQuery({
    queryKey: ['taskLogs', String(taskId), page, pageSize, level],
    queryFn: () =>
      tasksApi.getTaskLogs(taskId, {
        page,
        pageSize,
        level: level === 'all' ? undefined : level,
      }),
    retry: (count, failure) => count < 1 && canKeepTaskSnapshot(failure),
    refetchInterval: (query) =>
      active && !rejectedPage && (!query.state.error || canKeepTaskSnapshot(query.state.error)) ? 3000 : false,
    // A different task or log level must wait for its own total.
    placeholderData: (previous, previousQuery) =>
      previous && previousQuery?.queryKey[1] === String(taskId) && previousQuery.queryKey[4] === level
        ? { items: [], total: previous.total, page, page_size: pageSize }
        : undefined,
  });

  const interrupted = isError ? canKeepTaskSnapshot(error) : fetchStatus === 'paused';
  const failed =
    Boolean(rejectedPage) || ((isError || interrupted) && !(timeline && interrupted && data && !isPlaceholderData));
  // Older requests may finish after a page change or permission revocation.
  useLayoutEffect(() => {
    if (failed) resetOlder();
    return () => {
      generation.current++;
      request.current = false;
    };
  }, [failed, taskId, level, page, pageSize]);
  useLayoutEffect(() => {
    resetOlder();
    setRejectedPage(undefined);
    setReadAt(null);
    setExpandedRowKeys([]);
  }, [taskId]);
  const total = failed ? 0 : (data?.total ?? 0);
  const latestPage = Math.max(1, Math.ceil(total / pageSize));
  const unread = readAt === null ? 0 : Math.max(0, total - readAt);

  // Detail polling can observe completion just before the next log poll.
  useEffect(() => {
    if (wasActive.current && !active) void refetch();
    wasActive.current = active;
  }, [active, refetch]);

  // The API orders by ascending event ID. Its total tracks new events even on older pages.
  useLayoutEffect(() => {
    if (!following || isPlaceholderData || !data || failed || page >= latestPage) return;
    resetOlder();
    setPage(latestPage);
    setExpandedRowKeys([]);
  }, [data, failed, following, isPlaceholderData, latestPage, page]);

  function pause() {
    setReadAt((previous) => previous ?? total);
  }
  function follow() {
    if (page !== latestPage) {
      setExpandedRowKeys([]);
      resetOlder();
      setPage(latestPage);
    }
    setReadAt(null);
  }
  const handleLevelChange = (val: string) => {
    resetOlder();
    setRejectedPage(undefined);
    setLevel(val);
    setPage(1);
    setExpandedRowKeys([]);
    setReadAt(null);
  };
  const changePage = (nextPage: number, nextSize: number) => {
    if (timeline) pause();
    resetOlder();
    setPage(nextSize === pageSize ? nextPage : 1);
    setPageSize(nextSize);
    setExpandedRowKeys([]);
  };
  const toggleExpanded = (id: TaskEvent['id']) => {
    if (timeline && !expandedRowKeys.includes(id)) pause();
    setExpandedRowKeys((keys) => (keys.includes(id) ? keys.filter((key) => key !== id) : [...keys, id]));
  };

  const items: TaskEvent[] = failed ? [] : data?.items || [];
  const visible = failed || isPlaceholderData ? [] : [...olderPages.flat(), ...items];
  const previousPage = page - olderPages.length - 1;
  async function earlier(beforeInsert: () => void) {
    if (request.current || previousPage < 1) return;
    const current = generation.current;
    request.current = true;
    pause();
    setLoadingOlder(true);
    setOlderError(false);
    try {
      const data = await tasksApi.getTaskLogs(taskId, {
        page: previousPage,
        pageSize,
        level: level === 'all' ? undefined : level,
      });
      if (current !== generation.current) return;
      if (!data.items.length) {
        setOlderError(true);
        return;
      }
      beforeInsert();
      setOlderPages((older) => [data.items, ...older]);
    } catch (failure) {
      if (current !== generation.current) return;
      if (canKeepTaskSnapshot(failure)) setOlderError(true);
      else setRejectedPage(failure instanceof Error ? failure : new Error('无法访问任务日志'));
    } finally {
      if (current === generation.current) {
        request.current = false;
        setLoadingOlder(false);
      }
    }
  }
  async function retryLogs() {
    const refreshed = await refetch();
    if (refreshed.isSuccess) setRejectedPage(undefined);
  }
  const warnings = timeline && level === 'all' ? visible.filter((item) => item.level === 'warning') : [];
  function showWarning() {
    pause();
    const first = warnings[0];
    if (first && !expandedRowKeys.includes(first.id)) setExpandedRowKeys([...expandedRowKeys, first.id]);
    setWarningJump((value) => value + 1);
  }
  const pagination = !failed && !isLoading && total > 0 && (
    <ConsolePagination page={page} pageSize={pageSize} total={total} pageSizes={[20, 50, 100]} onChange={changePage} />
  );
  const filter = (
    <ConsoleSelect id="nfc-task-log-level" label="级别" value={level} onChange={handleLevelChange} options={levels} />
  );
  const feedback = failed ? (
    <div className="nfc-inline-error" role="alert">
      加载日志失败，{rejectedPage?.message ?? (error instanceof Error ? error.message : '网络异常')}
      <button type="button" disabled={isFetching} onClick={() => void retryLogs()}>
        重新加载
      </button>
    </div>
  ) : isLoading || isPlaceholderData ? (
    <div className="nfc-v2-task-loading" role="status">
      正在加载事件日志…
    </div>
  ) : items.length === 0 ? (
    <ConsoleEmpty title={level === 'all' ? '暂无事件日志' : '当前级别无匹配日志'} />
  ) : null;

  if (timeline)
    return (
      <>
        <header className="nfc-paper-log-bar">
          <span>
            {level === 'all' ? '全部事件' : '匹配事件'} <b>{!data || failed ? '—' : total.toLocaleString()}</b>
          </span>
          {warnings.length > 0 && (
            <button className="nfc-paper-log-jump" type="button" onClick={showWarning}
              aria-label={`已加载的日志中有 ${warnings.length} 条告警，定位首条`} title="定位已加载的首条告警">
              <TriangleAlert size={14} />
              {warnings.length} 条告警
              <ChevronRight size={14} />
            </button>
          )}
          {filter}
        </header>
        {feedback ? (
          <div className="nfc-paper-log-empty">{feedback}</div>
        ) : (
          <TaskLogTimeline
            key={`${taskId}/${level}/${page}/${pageSize}`}
            items={visible}
            taskId={taskId}
            loadingOlder={loadingOlder}
            olderError={olderError}
            earlier={previousPage > 0 ? earlier : undefined}
            following={Boolean(following)}
            onPause={pause}
            warningJump={warningJump}
            expanded={expandedRowKeys}
            onToggle={toggleExpanded}
          />
        )}
        {(total > Math.min(20, pageSize) || (pageSize !== 50 && pageSize !== 12)) && pagination}
        {!failed && data && (
          <footer className="nfc-paper-log-foot">
            {interrupted ? (
              <button type="button" className="nfc-paper-log-retry" disabled={isFetching} onClick={() => refetch()}>
                更新中断，重试
              </button>
            ) : (
              <small>{active ? '每 3 秒刷新' : total ? `已显示 ${visible.length} / ${total} 条` : '历史记录'}</small>
            )}
            {following ? (
              active && (
                <button type="button" onClick={pause}>
                  <Pause size={14} />
                  暂停跟随
                </button>
              )
            ) : (
              <button type="button" className="nfc-paper-log-return" onClick={follow}>
                <ArrowDownToLine size={16} />
                <span role="status">{unread ? `新增 ${unread.toLocaleString()} 条 · 回到最新` : '回到最新'}</span>
              </button>
            )}
          </footer>
        )}
      </>
    );

  const levelBadge = (lvl: TaskLogLevel) => {
    const config = TASK_LOG_LEVEL_MAP[lvl] || { color: 'default', label: lvl };
    return <span className={'nfc-v2-log-level is-' + lvl}>{config.label}</span>;
  };

  return (
    <section className="nfc-task-log-panel nfc-v2-task-log-panel">
      <header className="nfc-embedded-section-header nfc-v2-log-header">
        <div>
          <h3>事件日志</h3>
          {onOpenLogs && (
            <button type="button" className="nfc-paper-log-launch" onClick={(event) => onOpenLogs(event.currentTarget)}>
              <Logs size={16} />
              实时日志
            </button>
          )}
        </div>
        {filter}
      </header>
      {feedback ??
        (isMobile ? (
          <div className="nfc-task-log-mobile-list">
            {items.map((record) => {
              const context = sanitizeContext(record.context);
              const hasContext = Boolean(context && Object.keys(context).length > 0);
              return (
                <article className="nfc-task-log-mobile-card" key={record.id}>
                  <div className="nfc-task-log-mobile-topline">
                    {levelBadge(record.level)}
                    <time>{formatDateTime(record.timestamp)}</time>
                  </div>
                  <div className="nfc-task-log-mobile-event">{record.event_type}</div>
                  <p>{record.message || '—'}</p>
                  {hasContext && (
                    <details className="nfc-log-context">
                      <summary>查看上下文</summary>
                      <pre className="nfc-code-block">{JSON.stringify(context, null, 2)}</pre>
                    </details>
                  )}
                </article>
              );
            })}
          </div>
        ) : (
          <div className="nfc-v2-log-table-scroll">
            <table className="nfc-v2-log-table">
              <thead>
                <tr>
                  <th scope="col">时间</th>
                  <th scope="col">级别</th>
                  <th scope="col">事件类型</th>
                  <th scope="col">消息内容</th>
                  <th scope="col">上下文</th>
                </tr>
              </thead>
              <tbody>
                {items.map((record) => {
                  const context = sanitizeContext(record.context);
                  const hasContext = Boolean(context && Object.keys(context).length > 0);
                  const expanded = expandedRowKeys.includes(record.id);
                  const contextId = 'nfc-log-context-' + record.id;
                  return (
                    <React.Fragment key={record.id}>
                      <tr>
                        <td className="nfc-v2-task-date">{formatDateTime(record.timestamp)}</td>
                        <td>{levelBadge(record.level)}</td>
                        <td>
                          <code>{record.event_type}</code>
                        </td>
                        <td className="nfc-v2-log-message">{record.message || '—'}</td>
                        <td>
                          {hasContext ? (
                            <button
                              type="button"
                              aria-expanded={expanded}
                              aria-controls={expanded ? contextId : undefined}
                              className="nfc-v2-log-expand"
                              onClick={() => toggleExpanded(record.id)}
                            >
                              {expanded ? '收起' : '查看'}
                            </button>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                      {hasContext && expanded && (
                        <tr className="nfc-v2-log-context-row">
                          <td colSpan={5} id={contextId}>
                            <pre className="nfc-code-block">{JSON.stringify(context, null, 2)}</pre>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}
      {pagination}
    </section>
  );
};
