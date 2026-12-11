import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { onlineManager, queryOptions, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';

import { tasksApi } from '../../api/tasks';
import { workflowApi } from '../../api/workflows';

import { isSqliteId } from '../../utils/sqliteId';
import { readTaskRecycle } from '../../utils/recycleState';
import {
  quickRunConnection, quickRunConnectionInterrupted, quickRunExecutionId, quickRunFocusMissed,
  type QuickRunBrowserConnection, type QuickRunConnection,
} from './workflowQuickRunState';

import type { TaskDetail, TaskStatus } from '../../types/task';
import type { WorkflowPreviewResponse, WorkflowQuickRunResult } from '../../types/workflow';

export interface WorkflowRunReceipt {
  jobId: string;
  directory: string;
  workflowName: string;
  revision: number;
  preview: WorkflowPreviewResponse | null;
}

export interface WorkflowRunSnapshot {
  receipt: WorkflowRunReceipt;
  preparation?: TaskDetail;
  executionId: string | null;
  execution?: TaskDetail;
  account: string;
  connection: QuickRunConnection;
  lastAcceptedAt: number;
  result?: WorkflowQuickRunResult;
  resultReadFailed: boolean;
  error: unknown;
  refresh: () => void;
}

interface Activity {
  runs: WorkflowRunSnapshot[];
  remember: (receipt: WorkflowRunReceipt) => void;
}

const WorkflowRunContext = createContext<Activity | null>(null);
const phaseNames: Record<string, string> = {
  generate_plan: '生成计划', freeze: '冻结文件状态', validate: '校验计划', enqueue: '提交执行', queued: '等待执行',
};
const progressKey = 'workflow-quick-run-task';

interface ProgressSample { task: TaskDetail; restoredAt: number }

/** Keep the original authenticated task receipt available across workspace routes. */
export function WorkflowRunActivityProvider({ account, children, enabled = true }: {
  account: string; children: ReactNode; enabled?: boolean;
}) {
  const queryClient = useQueryClient();
  const [receipts, setReceipts] = useState<WorkflowRunReceipt[]>([]);
  const [browser, setBrowser] = useState<QuickRunBrowserConnection>(() => ({ online: onlineManager.isOnline(), resumedAt: 0 }));
  const focusedAt = useRef(0);
  const remember = useCallback((receipt: WorkflowRunReceipt) => {
    setReceipts(previous => previous.some(item => item.jobId === receipt.jobId)
      ? previous : [receipt, ...previous]);
  }, []);
  const preparation = useQueries({
    queries: receipts.map(receipt => ({ ...progressQuery(account, receipt.jobId, true, focusedAt), enabled })),
  });
  const executionIds = preparation.map(query => quickRunExecutionId(query.data?.task.checkpoint));
  const trackedExecutions = [...new Set(executionIds.filter((id): id is string => id !== null))];
  const executions = useQueries({
    queries: trackedExecutions.map(id => ({ ...progressQuery(account, id, false, focusedAt), enabled })),
  });
  const execution = executionIds.map(id => executions[trackedExecutions.indexOf(id ?? '')]);
  const sources = receipts.map((_, index) => execution[index] ?? preparation[index]);
  const hasQueued = enabled && sources.some(source => source.data?.task.status === 'queued');
  const worker = useQuery({
    queryKey: ['workerStatus'], queryFn: tasksApi.getWorkerStatus,
    enabled: hasQueued, refetchInterval: hasQueued ? 5000 : false, refetchOnWindowFocus: true, retry: false,
  });
  const results = useQueries({
    queries: receipts.map((receipt, index) => {
      const id = settled(execution[index]?.data?.task.status) ? executionIds[index] : null;
      return { ...workflowRunResultQuery(account, receipt.jobId, id), enabled: enabled && id !== null };
    }),
  });

  useEffect(() => onlineManager.subscribe(online => {
    setBrowser(previous => ({ ...previous, online, resumedAt: online && !previous.online ? Date.now() : previous.resumedAt }));
  }), []);
  useEffect(() => {
    if (!enabled) return;
    // Record the visibility boundary before starting a read, even if the browser stayed online.
    function onFocus() {
      if (document.visibilityState === 'hidden' || !onlineManager.isOnline()) return;
      const now = Date.now();
      focusedAt.current = now;
      setBrowser(previous => ({ ...previous, focusedAt: now }));
      void queryClient.refetchQueries({
        queryKey: [progressKey, account], type: 'active',
        predicate: query => canReadProgress(query.state.data as ProgressSample | undefined, query.state.error,
          query.queryKey[3] === 'preparation'),
      }, { cancelRefetch: false });
    }
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
  }, [account, enabled, queryClient]);

  const runs = receipts.map((receipt, index) => {
    const source = sources[index];
    const task = source.data?.task;
    return {
      receipt, account, preparation: preparation[index].data?.task, executionId: executionIds[index],
      execution: execution[index]?.data?.task, result: results[index].data, resultReadFailed: results[index].isError,
      error: source.error,
      connection: settled(task?.status) ? 'live' as const : quickRunConnection(task, {
        dataUpdatedAt: source.dataUpdatedAt, error: source.error, fetchStatus: source.fetchStatus,
        restoredAt: source.data?.restoredAt ?? 0,
      }, browser, worker),
      lastAcceptedAt: source.dataUpdatedAt,
      refresh: () => { void source.refetch(); },
    };
  });
  return <WorkflowRunContext.Provider value={{ remember, runs }}>{children}</WorkflowRunContext.Provider>;
}

/** Stop reading completed tasks and preparation tasks that already handed off. */
function canReadProgress(data: ProgressSample | undefined, error: unknown, preparing: boolean) {
  if (error != null && !quickRunConnectionInterrupted(error)) return false;
  if (preparing && quickRunExecutionId(data?.task.checkpoint)) return false;
  return !settled(data?.task.status);
}

/** Keep the last accepted task payload through temporary request failures. */
function progressQuery(account: string, id: string, preparing: boolean, focusedAt: RefObject<number>) {
  return queryOptions({
    queryKey: [progressKey, account, id, preparing ? 'preparation' : 'execution'],
    queryFn: async ({ client, queryKey }): Promise<ProgressSample> => {
      const previous = client.getQueryState<ProgressSample>(queryKey);
      const task = await tasksApi.getTaskDetail(id);
      const restored = quickRunConnectionInterrupted(previous?.error) ||
        quickRunFocusMissed(previous?.dataUpdatedAt ?? 0, focusedAt.current ?? 0);
      return { task, restoredAt: restored ? Date.now() : previous?.data?.restoredAt ?? 0 };
    },
    retry: false,
    refetchInterval: query => canReadProgress(query.state.data, query.state.error, preparing) ? 1500 : false,
    refetchOnReconnect: query => canReadProgress(query.state.data, query.state.error, preparing),
  });
}

/** Share the committed first page between the activity badge and reopened sheets. */
export function workflowRunResultQuery(account: string, jobId: string, executionId: string | null, page = 1) {
  return queryOptions({
    queryKey: ['workflow-quick-run-result', account, jobId, executionId, page],
    queryFn: async () => {
      const result = await workflowApi.getQuickRunResult(jobId, page);
      if (!result || result.execution_job_id !== executionId || typeof result.plan_id !== 'string' || !isSqliteId(result.plan_id)) {
        throw new Error('未取得对应执行任务的回执');
      }
      return result;
    },
    enabled: executionId !== null,
    staleTime: 15_000,
  });
}

/** Read the session's shared progress and registration action. */
export function useWorkflowRunActivity() {
  return useContext(WorkflowRunContext);
}

/** Find the shared progress snapshot for an open receipt. */
export function useWorkflowRunSnapshot(jobId?: string) {
  return useWorkflowRunActivity()?.runs.find(run => run.receipt.jobId === jobId);
}

/** Read the leaf execution status once a preparation job has handed off. */
export function workflowRunTask(run?: WorkflowRunSnapshot) {
  return run?.executionId ? run.execution : run?.preparation;
}

/** A paused run remains visible and can publish future progress after a resume. */
export function workflowRunActive(run: WorkflowRunSnapshot) {
  return !settled(workflowRunTask(run)?.status);
}

/** A preparation terminal state does not imply any file operations ran. */
export function workflowRunExecutionEnded(run?: WorkflowRunSnapshot) {
  return settled(run?.execution?.status);
}

/** Format the actual worker phase rather than estimating a percentage before execution. */
export function workflowRunStage(run?: WorkflowRunSnapshot) {
  const status = workflowRunTask(run)?.status;
  const phase = run?.preparation?.checkpoint?.phase;
  if (run?.result?.outcome === 'partial') return '部分完成';
  if (run?.connection === 'worker-offline') return '等待 Worker 上线';
  if (status === 'completed') return run?.executionId ? '已完成' : '准备已完成';
  if (status === 'failed') return run?.executionId ? '执行失败' : '准备失败';
  if (status === 'cancelled') return '已取消';
  if (status === 'cancel_requested') return '正在取消';
  if (status === 'paused') {
    const recycle = readTaskRecycle(run?.execution?.checkpoint);
    if (recycle?.status === 'awaiting') return '等待确认文件去向';
    if (recycle?.status === 'uncertain') {
      return recycle.staging_pending || recycle.staging_recovery_available ? '暂存位置待核对' : '回收结果待核对';
    }
    return '已暂停';
  }
  if (run?.executionId && status === 'running') return '正在整理';
  if (status === 'queued' || !status) return '等待执行';
  return typeof phase === 'string' ? phaseNames[phase] ?? '准备执行' : '准备执行';
}

/** Show the final directory component while preserving its exact full path in the receipt. */
export function workflowRunDirectoryName(directory: string) {
  return directory.split('/').filter(Boolean).at(-1) ?? directory;
}

function settled(status?: TaskStatus) {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}
