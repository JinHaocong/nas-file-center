import { api } from './client';
import type { PlanId } from '../types';
import type { TaskItem } from '../types/task';
import {
  WorkflowListItem,
  WorkflowResponse,
  WorkflowRevisionResponse,
  WorkflowRevisionCleanupPreview,
  WorkflowRevisionCleanupRequest,
  WorkflowRevisionCleanupResponse,
  WorkflowCreateRequest,
  WorkflowUpdateRequest,
  WorkflowRollbackRequest,
  WorkflowPreviewRequest,
  WorkflowPreviewResponse,
  WorkflowQuickRunRequest,
  WorkflowQuickRunResponse,
  WorkflowQuickRunIndexRequest,
  WorkflowQuickRunIndexResponse,
  WorkflowQuickRunResult,
  WorkflowGeneratePlanRequest,
  WorkflowGeneratePlanResponse,
  PlanRebuildPreviewRequest,
  PlanRebuildPreviewResponse,
  PlanRebuildRequest,
  PlanRebuildResponse,
} from '../types/workflow';

export const workflowApi = {
  listWorkflows: async (includeArchived: boolean = false): Promise<WorkflowListItem[]> => {
    return api.get<WorkflowListItem[]>(`/api/workflows?include_archived=${includeArchived}`);
  },

  getWorkflow: async (id: number): Promise<WorkflowResponse> => {
    return api.get<WorkflowResponse>(`/api/workflows/${id}`);
  },

  /** Read the latest scheduled task for this workflow. */
  latestRun: (id: string) => api.get<TaskItem | null>(`/api/workflows/${encodeURIComponent(id)}/latest-run`),

  getRevision: async (id: number, revision: number): Promise<WorkflowRevisionResponse> => {
    return api.get<WorkflowRevisionResponse>(`/api/workflows/${id}/revisions/${revision}`);
  },

  getWorkflowRevision: async (id: number, revision: number): Promise<WorkflowRevisionResponse> => {
    return api.get<WorkflowRevisionResponse>(`/api/workflows/${id}/revisions/${revision}`);
  },

  createWorkflow: async (data: WorkflowCreateRequest): Promise<WorkflowResponse> => {
    return api.post<WorkflowResponse>('/api/workflows', data);
  },

  updateWorkflow: async (id: number, data: WorkflowUpdateRequest): Promise<WorkflowResponse> => {
    return api.put<WorkflowResponse>(`/api/workflows/${id}`, data);
  },

  archiveWorkflow: async (
    id: number,
    expectedCurrentRevision: number
  ): Promise<{ status: string; archived: boolean }> => {
    return api.delete<{ status: string; archived: boolean }>(
      `/api/workflows/${id}?expected_current_revision=${expectedCurrentRevision}`
    );
  },

  permanentlyDeleteWorkflow: async (
    id: number,
    expectedCurrentRevision: number
  ): Promise<{ status: string; deleted: boolean; workflow_id: number; deleted_revision_count: number }> => {
    return api.delete<{ status: string; deleted: boolean; workflow_id: number; deleted_revision_count: number }>(
      `/api/workflows/${id}/permanent?expected_current_revision=${expectedCurrentRevision}&confirmation=DELETE`
    );
  },

  rollbackWorkflow: async (
    id: number,
    data: WorkflowRollbackRequest
  ): Promise<WorkflowResponse> => {
    return api.post<WorkflowResponse>(`/api/workflows/${id}/rollback`, data);
  },

  listRevisions: async (id: number): Promise<WorkflowRevisionResponse[]> => {
    return api.get<WorkflowRevisionResponse[]>(`/api/workflows/${id}/revisions`);
  },

  /** Read the revisions eligible for cleanup and the reasons each other revision is retained. */
  previewRevisionCleanup: (id: number | string) =>
    api.get<WorkflowRevisionCleanupPreview>(`/api/workflows/${encodeURIComponent(id)}/revision-cleanup`),

  /** Delete exactly the revision set the administrator reviewed. */
  cleanupRevisions: (id: number | string, data: WorkflowRevisionCleanupRequest) =>
    api.post<WorkflowRevisionCleanupResponse>(`/api/workflows/${encodeURIComponent(id)}/revision-cleanup`, data),

  previewWorkflow: async (
    id: number | string,
    data: WorkflowPreviewRequest
  ): Promise<WorkflowPreviewResponse> => {
    return api.post<WorkflowPreviewResponse>(`/api/workflows/${encodeURIComponent(id)}/preview`, data);
  },

  /** Queue an explicitly reviewed file workflow with a stable request token. */
  quickRun: (id: string, data: WorkflowQuickRunRequest): Promise<WorkflowQuickRunResponse> =>
    api.post<WorkflowQuickRunResponse>(`/api/workflows/${encodeURIComponent(id)}/quick-run`, data),

  /** Index the reviewed scope before rebuilding the quick-run preview. */
  indexForQuickRun: (id: string, data: WorkflowQuickRunIndexRequest): Promise<WorkflowQuickRunIndexResponse> =>
    api.post<WorkflowQuickRunIndexResponse>(`/api/workflows/${encodeURIComponent(id)}/quick-run/index`, data),

  /** Read committed results and one page of failed operations for the confirmed run. */
  getQuickRunResult: (jobId: string, page: number) => api.get<WorkflowQuickRunResult | null>(
    `/api/workflows/quick-runs/${encodeURIComponent(jobId)}/result?${new URLSearchParams({ page: String(page) })}`,
  ),

  generatePlan: async (
    id: number,
    data: WorkflowGeneratePlanRequest
  ): Promise<WorkflowGeneratePlanResponse> => {
    return api.post<WorkflowGeneratePlanResponse>(`/api/workflows/${id}/generate-plan`, data);
  },

  rebuildPlanPreview: async (
    planId: PlanId,
    data: PlanRebuildPreviewRequest = {}
  ): Promise<PlanRebuildPreviewResponse> => {
    return api.post<PlanRebuildPreviewResponse>(`/api/plans/${planId}/rebuild-preview`, data);
  },

  rebuildPlan: async (
    planId: PlanId,
    data: PlanRebuildRequest
  ): Promise<PlanRebuildResponse> => {
    return api.post<PlanRebuildResponse>(`/api/plans/${planId}/rebuild`, data);
  },
};

export const getWorkflowRevision = workflowApi.getWorkflowRevision;
