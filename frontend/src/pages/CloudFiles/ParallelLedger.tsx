import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Activity, ArrowLeft, CheckCircle2, ChevronRight, ListOrdered, Wifi, X } from 'lucide-react';

import type { CloudTransfer } from '../../api/cloudFiles';
import type { PikParallel } from '../../api/pikpak';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';

import {
  AdjustmentNotice,
  AllocationDialog,
  DownloadSettingsLink,
  Limits,
  adjustmentLabels,
} from './ParallelSummary';
import { ParallelSpeed } from './ParallelSpeed';
import { ActiveSummary, RunningTask, TaskDetail, WaitingTask } from './ParallelTasks';
import type { LedgerProps, PendingAction } from './TransferLedger';
import { isPikWaiting, latestTransferSnapshot, transferName } from './presentation';
import { pikGroups, pikTab, tabs, type PikTab } from './parallelPresentation';

interface Props extends LedgerProps {
  state: PikParallel;
  requestAction: (action: PendingAction) => void;
  acting: boolean;
  allSources?: () => void;
}

function initialTab(groups: ReturnType<typeof pikGroups>): PikTab {
  return groups.active.length
    ? 'active'
    : groups.queue.length
      ? 'queue'
      : groups.history.length
        ? 'history'
        : 'active';
}

/** Report observed handoffs only. A missing response is not evidence that a transfer has completed. */
function useCompletionNotice({ list }: Props['activity']) {
  const previous = useRef<CloudTransfer[]>([]);
  const [notice, show] = useState('');
  useEffect(() => {
    if (!list.data || list.isError || list.data.errors?.pikpak) return;
    const now = pikGroups(list.data.items);
    const prior = pikGroups(previous.current);
    const ended = now.history.find((task) => prior.active.some((active) => active.id === task.id));
    const promoted = now.active.some((task) => prior.queue.some((waiting) => waiting.id === task.id));
    previous.current = list.data.items;
    if (ended && (ended.status === 'completed' || ended.status === 'cancelled')) {
      show(
        transferName(ended) +
          (ended.status === 'completed' ? ' 已完成' : ' 已取消') +
          (promoted ? '，下一项已开始下载。' : '。')
      );
    }
  }, [list.data, list.isError]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => show(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  return notice;
}

const pageSize = 30;

export function ParallelLedger({
  state,
  activity,
  taskDetail,
  openId,
  onOpen,
  focusRequest,
  onInteract,
  onCollapse,
  requestAction,
  acting,
  onRetry,
  retryingId,
  retryError,
  allSources,
}: Props) {
  const groups = pikGroups(activity.transfers);
  const [tab, setTab] = useState<PikTab>(() => initialTab(groups));
  const [page, setPage] = useState(pageSize);
  const [explaining, explain] = useState(false);
  const feedback = useCompletionNotice(activity);
  const pane = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const { list } = activity;
  const { detail, observed } = taskDetail;
  const summary = activity.transfers.find((task) => task.id === openId);
  const last = observed?.id === openId ? observed : undefined;
  const snapshot = summary
    ? latestTransferSnapshot(summary, last, list.dataUpdatedAt, detail.dataUpdatedAt)
    : last;
  const task =
    snapshot?.provider === 'pikpak' && last && last.status === snapshot.status && !snapshot.files.length
      ? { ...snapshot, files: last.files }
      : snapshot;
  const requested = focusRequest?.id;
  const target = activity.transfers.find((item) => item.id === requested);
  const previousTab = useRef<PikTab>();
  const previousFocus = useRef<Props['focusRequest']>(null);
  const activeCount = groups.active.length;
  const queuedCount = groups.queue.length;
  const historyCount = groups.history.length;
  const previousCounts = useRef({ activeCount, queuedCount });

  useLayoutEffect(() => {
    // Opening a submitted receipt selects its queue, without hiding the other running jobs.
    if (focusRequest && previousFocus.current !== focusRequest && target) {
      setTab(pikTab(target));
      setPage(pageSize);
      previousFocus.current = focusRequest;
      pane.current?.focus({ preventScroll: true });
    }
  }, [focusRequest, target]);

  useEffect(() => {
    const prev = previousCounts.current;
    previousCounts.current = { activeCount, queuedCount };
    if (tab === 'queue' && prev.queuedCount > 0 && !queuedCount) setTab(initialTab(groups));
    if (tab === 'active' && prev.activeCount > 0 && !activeCount) setTab(initialTab(groups));
  }, [activeCount, queuedCount, historyCount, tab]);

  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = 0;
    setPage(pageSize);
    if (previousTab.current && openId)
      pane.current?.querySelector<HTMLButtonElement>('.pc-image-btn')?.focus({ preventScroll: true });
    previousTab.current = tab;
  }, [tab, openId]);

  function back() {
    if (task) setTab(pikTab(task));
    onOpen(null);
  }
  function retry(item: CloudTransfer) {
    return (
      item.can_retry && (
        <ConsoleButton
          size="sm"
          variant="primary"
          disabled={!onRetry || acting}
          loading={retryingId === item.id}
          leadingIcon={<ConsoleIcon name="refresh" size={13} />}
          onClick={() => onRetry?.(item)}
        >
          重试未完成项
        </ConsoleButton>
      )
    );
  }
  function cancel(item: CloudTransfer) {
    requestAction({ kind: 'cancel', id: item.id, waiting: isPikWaiting(item) });
  }

  const rows = groups[tab];
  const moreSources = allSources && (
    <button type="button" className="pc-alt" onClick={allSources}>
      全部来源
    </button>
  );
  return (
    <section
      className="nfc-cloud-files-ledger pc-ledger"
      data-stage={state.stage}
      ref={pane}
      id="nfc-cloud-files-transfers"
      aria-label="传输任务"
      tabIndex={-1}
      onFocusCapture={onInteract}
    >
      <header className="nfc-cloud-ledger-header">
        <div className="nfc-cloud-ledger-title">
          {openId ? (
            <button type="button" className="pc-image-btn" onClick={back} aria-label="返回传输任务">
              <ArrowLeft size={17} />
            </button>
          ) : (
            <Activity size={16} />
          )}
          <h2>{openId ? '任务详情' : '传输任务'}</h2>
        </div>
        <div className="nfc-cloud-ledger-controls">
          {!openId && moreSources}
          <DownloadSettingsLink />
          <ConsoleButton
            variant="ghost"
            size="sm"
            leadingIcon={<X size={16} />}
            aria-label="折叠传输任务"
            onClick={onCollapse}
          />
        </div>
      </header>
      <div className="pc-scroll" role="region" aria-label="PikPak 传输任务列表" tabIndex={0} ref={scroll}>
        {(list.isError || list.data?.errors?.pikpak) && (
          <p className="pc-meta pc-error" role="alert">
            暂时无法刷新 PikPak 传输。
            <ConsoleButton size="sm" variant="ghost" onClick={() => void list.refetch()}>
              重试
            </ConsoleButton>
          </p>
        )}
        {retryError && (
          <p className="pc-meta pc-error" role="alert">
            {retryError.message}
          </p>
        )}
        {openId ? (
          task ? (
            <TaskDetail
              key={task.id}
              task={task}
              state={state}
              loading={detail.isPending}
              failed={detail.isError}
              actions={
                <>
                  {task.can_cancel && (
                    <ConsoleButton size="sm" variant="ghost" onClick={() => cancel(task)}>
                      {isPikWaiting(task) ? '取消排队' : '取消复制'}
                    </ConsoleButton>
                  )}
                  {task.can_delete && (
                    <ConsoleButton
                      size="sm"
                      variant="ghost"
                      disabled={retryingId === task.id}
                      leadingIcon={<ConsoleIcon name="trash" size={14} />}
                      onClick={() => requestAction({ kind: 'delete', id: task.id })}
                    >
                      删除记录
                    </ConsoleButton>
                  )}
                  {retry(task)}
                </>
              }
            />
          ) : (
            <p className="pc-meta" role="status">
              {detail.isPending ? '正在读取任务…' : '详情暂不可用。'}
            </p>
          )
        ) : (
          <>
            <div className="pc-top">
              <AdjustmentNotice state={state} feedback={feedback} />
              <ParallelSpeed samples={activity.pikSamples} active={activeCount > 0} />
              <Limits state={state} explain={() => explain(true)} />
            </div>
            <div className="pc-tabs" role="group" aria-label="按传输状态筛选">
              {(Object.keys(tabs) as PikTab[]).map((key) => (
                <button type="button" key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
                  {tabs[key]}
                  <small>{groups[key].length}</small>
                </button>
              ))}
            </div>
            <div className="pc-body" key={tab}>
              {rows
                .slice(0, page)
                .map((item) =>
                  tab === 'active' ? (
                    <RunningTask key={item.id} task={item} more={() => onOpen(item.id)} />
                  ) : (
                    <WaitingTask
                      key={item.id}
                      task={item}
                      state={state}
                      more={() => onOpen(item.id)}
                      cancel={() => cancel(item)}
                      retry={retry(item)}
                      remove={
                        tab === 'history' && item.can_delete
                          ? () => requestAction({ kind: 'delete', id: item.id })
                          : undefined
                      }
                      removeDisabled={acting || retryingId === item.id}
                    />
                  )
                )}
              {rows.length > page && (
                <ConsoleButton size="sm" variant="ghost" onClick={() => setPage((n) => n + pageSize)}>
                  显示更多任务（{page} / {rows.length}）
                </ConsoleButton>
              )}
              {!rows.length && (
                <div className="pc-empty">
                  {tab === 'active' ? <CheckCircle2 /> : <ListOrdered />}
                  {tab === 'active' ? '没有正在下载的文件' : tab === 'queue' ? '暂无排队任务' : '暂无已结束的任务'}
                </div>
              )}
              {tab === 'queue' && !!rows.length && <ActiveSummary tasks={groups.active} view={onOpen} />}
            </div>
          </>
        )}
      </div>
      {!openId && (
        <footer className="pc-footer">
          <span>
            <Wifi size={13} />
            {state.proxy}
          </span>
          <button type="button" onClick={() => explain(true)}>
            <span className="pc-dot" />
            {state.auto ? adjustmentLabels[state.stage] : '手动设置'}
            <ChevronRight size={13} />
          </button>
        </footer>
      )}
      {explaining && <AllocationDialog state={state} tasks={groups.active} close={() => explain(false)} />}
    </section>
  );
}
