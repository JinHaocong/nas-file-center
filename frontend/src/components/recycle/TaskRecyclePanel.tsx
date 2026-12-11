import { useId, useRef } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleConfirmDialog } from '../ui/ConsoleConfirmDialog';
import { CodePath } from '../ui/CodePath';
import { RecycleNotice } from './RecycleNotice';

import { getStructuredApiError } from '../../api/errors';
import { tasksApi } from '../../api/tasks';
import { taskRecycleReview } from '../../utils/recycleState';

import type { RecycleDecision, TaskRecycleState } from '../../types/recycle';
import type { TaskId, TaskStatus } from '../../types/task';

/** Keep the decision and the outcome next to the same task's execution progress. */
export function TaskRecyclePanel({ taskId, taskStatus, state, disabled, reviewOpen, onReviewOpenChange }: {
  taskId: TaskId;
  taskStatus: TaskStatus;
  state: TaskRecycleState;
  disabled: boolean;
  reviewOpen: boolean;
  onReviewOpenChange: (open: boolean) => void;
}) {
  const headingId = useId();
  const queryClient = useQueryClient();
  const inFlight = useRef(false);
  const decision = useMutation({
    mutationFn: ({ action, reviewToken }: { action: RecycleDecision; reviewToken?: string }) =>
      tasksApi.chooseRecycleDestination(taskId, action, reviewToken),
    onSuccess: (_result, { action }) => {
      if (action === 'review_recycled' || action === 'recover_staging') onReviewOpenChange(false);
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['taskDetail', String(taskId)] }),
        queryClient.invalidateQueries({ queryKey: ['tasksList'] }),
        queryClient.invalidateQueries({ queryKey: ['taskLogs', String(taskId)] }),
        queryClient.invalidateQueries({ queryKey: ['planDetail'] }),
      ]);
      inFlight.current = false;
    },
  });
  const recovered = state.recycled_count.toLocaleString();
  const remaining = state.remaining_count.toLocaleString();
  const quarantined = state.quarantined_count ?? 0;
  const awaiting = state.status === 'awaiting';
  const uncertain = state.status === 'uncertain';
  const review = taskRecycleReview(state);
  const stagingPending = uncertain && (state.staging_pending === true || state.staging_recovery_available === true);
  const stagingReview = review?.action === 'recover_staging';
  const disabledActions = disabled || decision.isPending;
  const done = taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'cancelled';
  const resumed = state.recycled_count > 0 && !done;
  const statusCopy = {
    awaiting: {
      title: '等待确认文件去向',
      notice: resumed ? '执行中极空间授权失效' : '极空间授权不可用',
      body: resumed ? `已回收的文件保留在极空间回收站。请决定剩余 ${remaining} 项的去向。`
        : `文件还未移动。请决定本次 ${remaining} 项的去向。`,
    },
    uncertain: {
      title: stagingPending ? '暂存位置待核对' : '回收结果待核对',
      notice: stagingPending ? '回收请求尚未发送' : '极空间未返回可确认的结果',
      body: stagingPending ? '文件的暂存位置需要核对。核对完成后才能继续本次任务。'
        : '已发送的回收请求仍待核对。核对完成后才能决定剩余文件的去向。',
    },
    native: {
      title: done && state.recycled_count > 0 ? '已移入极空间回收站' : '移入极空间回收站',
      notice: done ? `${recovered} 项已回收` : '去向：极空间回收站',
      body: '如需恢复，请在极空间打开回收站。',
    },
    quarantine: {
      title: resumed ? '正在处理剩余文件' : '本次改用隔离区',
      notice: resumed ? '剩余文件改用隔离区' : '去向：NAS File Center 隔离区',
      body: resumed ? `${recovered} 项已进入极空间回收站，剩余 ${remaining} 项按已核对计划移入应用隔离区。`
        : done ? '可在 NAS File Center 隔离区查看和恢复已处理的文件。'
        : '只应用到本次任务。符合校验条件的文件将由后台移入隔离区。',
    },
    stopped: {
      title: '本次任务已终止',
      notice: '已保留处理记录',
      body: state.recycled_count > 0 ? `${recovered} 项已进入极空间回收站，剩余 ${remaining} 项留在原处。`
        : `剩余 ${remaining} 项留在原处。`,
    },
  }[state.status];

  /** Prevent double clicks between submission and the first committed update. */
  function submitDecision(action: RecycleDecision) {
    if (taskStatus !== 'paused' || disabledActions || inFlight.current) return;
    const reviewAction = action === 'review_recycled' || action === 'recover_staging';
    const reviewToken = reviewAction && reviewOpen && review?.action === action ? review.token : undefined;
    if (reviewAction ? !reviewToken : !awaiting) return;
    inFlight.current = true;
    decision.mutate({ action, reviewToken });
  }

  return <section className="nfc-recycle-review nfc-recycle-preview" aria-labelledby={headingId}>
    <h3 id={headingId}>{statusCopy.title}</h3>
    <RecycleNotice title={statusCopy.notice} warning={awaiting || uncertain}>{statusCopy.body}</RecycleNotice>
    <dl>
      <div><dt>已进入极空间回收站</dt><dd>{recovered} 项</dd></div>
      <div><dt>剩余待处理</dt><dd>{remaining} 项</dd></div>
      {quarantined > 0 && <div><dt>已移入隔离区</dt><dd>{quarantined.toLocaleString()} 项</dd></div>}
    </dl>
    {uncertain && state.pending_file && <p className="nfc-recycle-detail">待核对文件：{state.pending_file}</p>}
    {awaiting && taskStatus === 'paused' && <div className="nfc-recycle-choices">
      <ConsoleButton onClick={() => submitDecision('stop')} disabled={disabledActions}
        loading={decision.isPending && decision.variables?.action === 'stop'}>终止本次</ConsoleButton>
      <ConsoleButton variant="primary" onClick={() => submitDecision('quarantine')} disabled={disabledActions}
        loading={decision.isPending && decision.variables?.action === 'quarantine'}>
        {resumed ? '剩余移入隔离区' : '本次改用隔离区'}
      </ConsoleButton>
    </div>}
    {decision.isError && !reviewOpen &&
      <p className="nfc-recycle-detail" role="alert">{getStructuredApiError(decision.error).message}</p>}
    <ConsoleConfirmDialog open={reviewOpen && Boolean(review)}
      onOpenChange={onReviewOpenChange} title={stagingReview ? '核对暂存位置' : '核对回收结果'}
      confirmText={stagingReview ? '重新核对' : '确认已回收并继续'}
      busy={decision.isPending} disabled={disabled || taskStatus !== 'paused'} danger={false}
      onConfirm={() => { if (review) submitDecision(review.action); }}
      description={<div className="nfc-recycle-preview">
        <p>{stagingReview ? 'Worker 会先核对并恢复暂存位置，再继续本次任务。'
          : '请在极空间回收站核对以下路径。确认找到对应条目后再继续本次任务。'}</p>
        {review && <CodePath value={review.path} copy={false} />}
        {decision.isError && <p role="alert">{getStructuredApiError(decision.error).message}</p>}
      </div>} />
  </section>;
}
