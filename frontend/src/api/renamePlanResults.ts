import { api } from './client';

export type RenameResultFilter = 'all' | 'attention';

export interface RenameResultItem {
  id: string;
  source: string;
  target: string | null;
  state: string;
  reason: string | null;
  occupied_path: string | null;
}

export interface RenamePlanResult {
  scope: string | null;
  task_id: string | null;
  total: number;
  summary: { completed: number; failed: number; skipped: number; stale: number; pending: number };
  items: RenameResultItem[];
}

export interface RenameRecheckItem {
  id: string;
  source: string;
  target: string | null;
  status: 'ready' | 'blocked';
  reason: string | null;
  occupied_path: string | null;
}

export const renamePlanResultsApi = {
  read: (planId: string, page: number, pageSize: number, outcome: RenameResultFilter) => {
    const params = new URLSearchParams({ page: String(page), page_size: String(pageSize), outcome });
    return api.get<RenamePlanResult>(`/api/plans/${planId}/rename-results?${params}`);
  },

  /** Recheck only the exact recorded mappings identified by the selected rows. */
  recheck: (planId: string, itemIds: string[]) =>
    api.post<{ items: RenameRecheckItem[] }>(`/api/plans/${planId}/rename-results/recheck`, { item_ids: itemIds }),
};
