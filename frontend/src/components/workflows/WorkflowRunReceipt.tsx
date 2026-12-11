import { useCallback, useRef, type MutableRefObject } from 'react';
import { Link } from 'react-router-dom';

import { computeProgressPercentage } from '../tasks/task_utils';
import { CodePath } from '../ui/CodePath';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { ProgressMotionTrack } from '../ui/ProgressMotionTrack';

import { getStructuredApiError } from '../../api/errors';
import { readTaskRecycle } from '../../utils/recycleState';

import {
  useWorkflowRunSnapshot, workflowRunDirectoryName, workflowRunExecutionEnded, workflowRunStage, workflowRunTask,
  type WorkflowRunReceipt, type WorkflowRunSnapshot,
} from './WorkflowRunActivity';
import { WorkflowRunResultPanel } from './WorkflowRunResultPanel';

import type { WorkflowPreviewResponse } from '../../types/workflow';

const operationNames: Record<string, string> = {
  move: '移动', rename: '改名', quarantine: '回收文件', touch: '更新时间戳', rmdir_empty: '清理空目录',
};
const stages = ['生成计划', '冻结文件状态', '校验计划', '执行整理'];
const phaseOrder = ['generate_plan', 'freeze', 'validate', 'enqueue', 'queued'];

const countsFor = (preview: WorkflowPreviewResponse) =>
  Object.entries(preview.file_summary?.operation_counts ?? {}).filter(([, count]) => count > 0);

/** Display the real execution meter, using the same paint and semantics across surfaces. */
export function workflowRunPercent(run?: WorkflowRunSnapshot) {
  const progress = run?.execution?.progress;
  if (!progress || workflowRunExecutionEnded(run) || (run.execution?.status === 'queued' && !run.execution.started_at) ||
      !Number.isFinite(progress.current) || !Number.isFinite(progress.total)) return null;
  return computeProgressPercentage(progress.current, progress.total, Number.isFinite(progress.percent) ? progress.percent : null);
}

/** The initial preview keeps whole-run totals even though it shows a limited path sample. */
export function WorkflowRunPreview({ preview }: { preview: WorkflowPreviewResponse }) {
  const counts = countsFor(preview);
  return <section className="nfc-workflow-quick-run-preview" aria-label="执行预览">
    <div className="nfc-workflow-quick-run-heading">
      <h3>执行预览</h3><span>{preview.planned_operations_count.toLocaleString()} 项操作</span>
    </div>
    {counts.length > 0 && <dl className="nfc-workflow-quick-run-counts">
      {counts.map(([operation, count]) => <div key={operation}>
        <dt>{operationNames[operation] ?? '其他操作'}</dt><dd>{count.toLocaleString()}</dd>
      </div>)}
    </dl>}
    {preview.planned_operations_count === 0 && <p>本目录没有需要执行的操作。</p>}
    {preview.items.length > 0 && <ul className="nfc-workflow-quick-run-samples" aria-label="预览操作示例">
      {preview.items.map((item, index) => <li key={index}>
        <strong>{operationNames[item.operation] ?? item.operation}</strong>
        <CodePath value={item.source_path} copy={false} />
        {item.target_path && item.target_path !== item.source_path && <div className="nfc-workflow-quick-run-target">
          <ConsoleIcon name="arrow-right" size={14} /><CodePath value={item.target_path} copy={false} />
        </div>}
      </li>)}
    </ul>}
    {preview.total_pages > 1 && <p className="nfc-workflow-quick-run-caption">
      上方计数包含全部操作，路径仅展示前 {preview.items.length} 项。
    </p>}
  </section>;
}

const connectionCopy = {
  reconnecting: { icon: 'wifi-off', title: '正在重新连接', description: '连接中断，保留上次收到的进度。', tone: 'warning' },
  restored: { icon: 'wifi', title: '已重新连接', description: '已取得服务器的最新进度。', tone: 'success' },
  'worker-offline': { icon: 'clock', title: 'Worker 离线', description: '任务已排队，等待 Worker 上线。', tone: 'warning' },
} as const;
const acceptanceTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Keep communication updates below the execution track. */
function WorkflowRunConnection({ connection }: { connection?: WorkflowRunSnapshot['connection'] }) {
  if (!connection || connection === 'unavailable' || connection === 'live') return null;
  const banner = connectionCopy[connection];
  return <div className="nfc-run-receipt-banner" role="status" data-tone={banner.tone}>
    <ConsoleIcon name={banner.icon} size={16} />
    <div><strong>{banner.title}</strong><p>{banner.description}</p></div>
  </div>;
}

/** Preserve the meter and its acceptance time during a communication outage. */
function WorkflowRunProgress({ run }: { run?: WorkflowRunSnapshot }) {
  const status = run?.connection ?? 'live';
  const task = workflowRunTask(run);
  const percent = workflowRunPercent(run);
  const waitingForWorker = status === 'worker-offline' && percent === null;
  const lastAccepted = run?.lastAcceptedAt ? acceptanceTime.format(run.lastAcceptedAt) : null;
  const heading = status === 'reconnecting' ? (lastAccepted ? '上次记录的进度' : '正在同步进度') : workflowRunStage(run);
  const showTimestamp = lastAccepted && (status === 'reconnecting' || status === 'unavailable');
  const justUpdated = Boolean(run?.lastAcceptedAt && Date.now() - run.lastAcceptedAt < 5000);
  return <section aria-label="执行进度" className="nfc-run-receipt-progress" data-connection={status}
      data-failed={task?.status === 'failed' || undefined}>
      <header><h3><ConsoleIcon name={task?.status === 'failed' ? 'info' : percent === null ? 'clock' : 'activity'} size={17} />
        {heading}</h3>{percent !== null && <strong className="nfc-run-percent">{percent}%</strong>}</header>
      {percent !== null && <ProgressMotionTrack value={percent}>
        <progress max={100} value={percent} aria-label="任务完成进度">{percent}%</progress>
      </ProgressMotionTrack>}
      <small>{percent !== null && run?.execution ?
        `已处理 ${run.execution.progress.current.toLocaleString()} / ${run.execution.progress.total.toLocaleString()} 项`
        : waitingForWorker ? (task?.started_at ? '已重新入队，等待继续执行' : '已加入队列，尚未开始执行')
        : task?.progress.message || '任务已提交，正在读取进度…'}
        {showTimestamp && ` · 上次更新 ${lastAccepted}`}
        {(status === 'restored' || (status === 'live' && percent !== null && justUpdated)) && ' · 刚刚更新'}</small>
      {task?.status === 'completed' && !run?.executionId && <small>暂未取得执行任务编号。</small>}
      {task?.error && <p role="alert" className="nfc-run-receipt-error">{task.error}</p>}
      {status === 'unavailable' && run && <div className="nfc-run-receipt-error" role="alert">
        <p>{getStructuredApiError(run.error).message}</p>
        <ConsoleButton size="sm" onClick={run.refresh}>重新读取进度</ConsoleButton>
      </div>}
    </section>;
}

/** Only the committed handoff confirms completion of the three preparation steps. */
function WorkflowRunSteps({ run }: { run?: WorkflowRunSnapshot }) {
  const phase = run?.preparation?.checkpoint?.phase;
  const phaseIndex = typeof phase === 'string' ? phaseOrder.indexOf(phase) : -1;
  const activeStage = run?.executionId ? stages.length - 1 : Math.min(stages.length - 1, phaseIndex);
  const last = stages.length - 1;
  const status = workflowRunTask(run)?.status;
  const failedCount = run?.result?.failed_count ?? 0;
  const needsAttention = failedCount > 0 || run?.result?.outcome === 'partial' || status === 'failed' || status === 'cancelled';
  return <ol className="nfc-run-receipt-steps" aria-label="工作流执行步骤">{stages.map((stage, index) => {
    const completed = index < activeStage || (index === last && run?.execution?.status === 'completed' && !needsAttention);
    const attention = activeStage === index && needsAttention;
    const current = activeStage === index && !completed && !attention;
    const stepLabel = completed ? '完成' : attention ? (failedCount > 0 ? `有 ${failedCount} 项待处理` : workflowRunStage(run)) : !current ? '等待'
      : run?.connection === 'reconnecting' ? '状态待更新' : workflowRunStage(run);
    return <li key={stage} data-completed={completed || undefined} data-current={current || undefined}
      data-attention={attention || undefined} aria-current={current ? 'step' : undefined} title={stepLabel}>
      <span className="nfc-run-step-mark"><ConsoleIcon name={completed ? 'check' : attention ? 'info' : current && status === 'running' ? 'activity' : 'clock'} size={13} /></span>
      <strong>{stage}</strong><small className="nfc-run-step-status">{stepLabel}</small>
    </li>;
  })}</ol>;
}

/** Show the receipt identity in either of its launch surfaces. */
export function WorkflowRunReceiptIcon() {
  return <span className="nfc-run-receipt-title-icon" aria-hidden="true"><ConsoleIcon name="workflow" size={19} /></span>;
}

/** Preserve the selected directory while the preview folds into the running receipt. */
export function WorkflowRunReceiptBody({ receipt }: { receipt: WorkflowRunReceipt }) {
  const run = useWorkflowRunSnapshot(receipt.jobId);
  const executionEnded = workflowRunExecutionEnded(run);
  const steps = <WorkflowRunSteps run={run} />;
  return <div className="nfc-run-receipt-body" data-terminal={executionEnded || undefined}>
    <div className="nfc-run-receipt-directory">
      <span className="nfc-run-receipt-icon"><ConsoleIcon name="folder-open" size={18} /></span>
      <div><strong>{workflowRunDirectoryName(receipt.directory)}</strong><CodePath value={receipt.directory} /></div>
    </div>
    <div className="nfc-run-receipt-workflow">
      <span><ConsoleIcon name="workflow" size={17} />{receipt.workflowName}</span>
      <small>第 {receipt.revision} 版</small>
    </div>
    {receipt.preview && <details className="nfc-run-receipt-preview">
      <summary><ConsoleIcon name="list-checks" size={16} /><strong>执行预览</strong>
        <span>{receipt.preview.planned_operations_count.toLocaleString()} 项操作</span>
        <ConsoleIcon name="chevron-down" size={14} /></summary>
      <WorkflowRunPreview preview={receipt.preview} />
    </details>}
    {executionEnded && run ? <WorkflowRunResultPanel run={run}>{steps}</WorkflowRunResultPanel> : <>
      <WorkflowRunProgress run={run} />
      {steps}
      <WorkflowRunConnection connection={run?.connection} />
    </>}
  </div>;
}

/** Keep the acknowledgement in the confirmation footer when it becomes a receipt. */
export function WorkflowRunReceiptFooter({ receipt, onClose, closeRef }: {
  receipt: WorkflowRunReceipt;
  onClose: () => void;
  closeRef?: MutableRefObject<HTMLElement | null>;
}) {
  const run = useWorkflowRunSnapshot(receipt.jobId);
  const id = run?.executionId ?? receipt.jobId;
  const recycle = readTaskRecycle(run?.execution?.checkpoint);
  const chooseDestination = run?.execution?.status === 'paused' && recycle?.status === 'awaiting';
  const terminal = workflowRunExecutionEnded(run);
  const queued = workflowRunTask(run)?.status === 'queued';
  const directory = run?.resultReadFailed ? null : run?.result?.result_directory;
  const primary = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);
  /** Transfer focus if the primary action changes while the user is focused on it. */
  const bindPrimary = useCallback((element: HTMLElement | null) => {
    if (!element) restoreFocus.current = primary.current === document.activeElement;
    else if (restoreFocus.current) {
      restoreFocus.current = false;
      element.focus({ preventScroll: true });
    }
    primary.current = element;
    if (closeRef) closeRef.current = element;
  }, [closeRef]);
  return <div className="nfc-run-receipt-footer">
    <span className="nfc-run-receipt-ack"><ConsoleIcon name={terminal ? 'check-circle' : queued ? 'clock' : 'play'} size={16} />
      {terminal ? '执行回执' : queued ? '已入队' : '已提交'}</span>
    <div><Link ref={chooseDestination ? bindPrimary : undefined} to={'/tasks?task=' + encodeURIComponent(id)}
      aria-label={chooseDestination ? '选择任务 #' + id + ' 的文件去向' : '查看任务 #' + id}
      onClick={onClose} className={'nfc-console-button nfc-console-button-' + (chooseDestination ? 'primary' : 'secondary')}>
      <ConsoleIcon name="arrow-right" size={14} />{chooseDestination ? '选择文件去向' : '查看任务'}</Link>
      {directory ? <Link ref={bindPrimary} className="nfc-console-button nfc-console-button-primary"
        to={'/dashboard?' + new URLSearchParams({ directory })} onClick={onClose}>
        <ConsoleIcon name="folder-open" size={15} />打开结果目录
      </Link> : <ConsoleButton ref={chooseDestination ? undefined : bindPrimary}
        variant={chooseDestination ? 'secondary' : 'primary'} onClick={onClose}
        leadingIcon={<ConsoleIcon name={terminal ? 'x' : 'chevron-down'} size={15} />}>
        {terminal ? '关闭回执' : '收起进度'}
      </ConsoleButton>}</div>
  </div>;
}
