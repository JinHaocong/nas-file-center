import { api } from './client';
import type { MediaBatchScanProgress } from './mediaOrganizerBatch';
import type { RecycleDecision } from '../types/recycle';
import {
  TaskItem,
  TaskId,
  TaskDetail,
  PaginatedTasksResponse,
  PaginatedTaskEventsResponse,
  WorkerStatus,
  RetryTaskResponse,
  DeleteTaskResponse,
  ClearTaskHistoryResponse,
  MediaCleanupOptions,
  OrganizerReportInventoryResponse,
  TerminalTaskStatus,
  TaskProgress,
} from '../types/task';

export interface ActiveQueueTask {
  id: string;
  job_type: string;
  status: 'queued' | 'running' | 'cancel_requested';
  progress: Pick<TaskProgress, 'current' | 'total' | 'percent'>;
  directory?: string;
  scan_phase?: MediaBatchScanProgress['phase'];
}

interface ActiveQueue {
  items: ActiveQueueTask[];
  total: number;
}

export interface ListTasksParams {
  page?: number;
  pageSize?: number;
  status?: string;
  jobType?: string;
  keyword?: string;
}

export interface ListTaskLogsParams {
  page?: number;
  pageSize?: number;
  level?: string;
}

export const tasksApi = {
  /** Load a bounded snapshot of the active worker queue when its panel is open. */
  getActiveQueue: (): Promise<ActiveQueue> => api.get<ActiveQueue>('/api/tasks/queue'),

  /** Read a page of the smart organizer report inventory. */
  getOrganizerReports: (page: number, pageSize: number): Promise<OrganizerReportInventoryResponse> => {
    const query = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
    return api.get<OrganizerReportInventoryResponse>(`/api/tasks/organizer-reports?${query}`);
  },

  /** An explicit keyword, including an empty one, requests the history ledger view. */
  listTasks: (params: ListTasksParams = {}): Promise<PaginatedTasksResponse> => {
    const searchParams = new URLSearchParams();
    if (params.page !== undefined) {
      searchParams.set('page', String(params.page));
    }
    if (params.pageSize !== undefined) {
      searchParams.set('page_size', String(params.pageSize));
    }
    if (params.status && params.status !== 'all') {
      searchParams.set('status', params.status);
    }
    if (params.jobType && params.jobType !== 'all') {
      searchParams.set('job_type', params.jobType);
    }
    if (params.keyword !== undefined) {
      searchParams.set('q', params.keyword);
    }
    const qs = searchParams.toString();
    return api.get<PaginatedTasksResponse>(`/api/tasks${qs ? `?${qs}` : ''}`);
  },

  getTaskDetail: (taskId: TaskId): Promise<TaskDetail> => {
    return api.get<TaskDetail>(`/api/tasks/${taskId}`);
  },

  getTaskLogs: (taskId: TaskId, params: ListTaskLogsParams = {}): Promise<PaginatedTaskEventsResponse> => {
    const searchParams = new URLSearchParams();
    if (params.page !== undefined) {
      searchParams.set('page', String(params.page));
    }
    if (params.pageSize !== undefined) {
      searchParams.set('page_size', String(params.pageSize));
    }
    if (params.level && params.level !== 'all') {
      searchParams.set('level', params.level);
    }
    const qs = searchParams.toString();
    return api.get<PaginatedTaskEventsResponse>(`/api/tasks/${taskId}/logs${qs ? `?${qs}` : ''}`);
  },

  getWorkerStatus: (): Promise<WorkerStatus> => {
    return api.get<WorkerStatus>('/api/tasks/worker');
  },

  pauseTask: (taskId: TaskId): Promise<TaskItem> => {
    return api.post<TaskItem>(`/api/tasks/${taskId}/pause`);
  },

  resumeTask: (taskId: TaskId): Promise<TaskItem> => {
    return api.post<TaskItem>(`/api/tasks/${taskId}/resume`);
  },

  /** Resolve the destination only for the remaining operations in this task. */
  chooseRecycleDestination: (taskId: TaskId, decision: RecycleDecision, reviewToken?: string) =>
    api.post<unknown>(`/api/tasks/${taskId}/recycle-decision`, {
      decision, ...(reviewToken !== undefined ? { review_token: reviewToken } : {}),
    }),

  cancelTask: (taskId: TaskId): Promise<TaskItem> => {
    return api.post<TaskItem>(`/api/tasks/${taskId}/cancel`);
  },

  retryTask: (taskId: TaskId): Promise<RetryTaskResponse> => {
    return api.post<RetryTaskResponse>(`/api/tasks/${taskId}/retry`);
  },

  /** Keep the original DELETE URL unless the user selected extra media cleanup. */
  deleteTask: (taskId: TaskId, options?: MediaCleanupOptions): Promise<DeleteTaskResponse> => {
    const query = new URLSearchParams();
    if (options?.clear_media_cache) query.set('clear_media_cache', 'true');
    if (options?.clear_media_ignores) query.set('clear_media_ignores', 'true');
    return api.delete<DeleteTaskResponse>(`/api/tasks/${taskId}${query.size ? '?' + query : ''}`);
  },

  clearTaskHistory: (statuses: TerminalTaskStatus[], options?: MediaCleanupOptions): Promise<ClearTaskHistoryResponse> => {
    return api.post<ClearTaskHistoryResponse>('/api/tasks/clear-history', { ...options, statuses });
  },
};

