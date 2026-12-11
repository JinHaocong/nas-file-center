import { DedupeScorerConfig, DedupeSummary } from './dedupe';

export type FilterLeafField = 'path' | 'name' | 'extension' | 'size' | 'mtime' | 'media_type';
export type FilterLeafOperator = 'eq' | 'neq' | 'contains' | 'startswith' | 'endswith' | 'in' | 'nin' | 'gt' | 'gte' | 'lt' | 'lte';

export interface FilterLeafNode { field: FilterLeafField; operator: FilterLeafOperator; value: string | number | string[]; case_sensitive?: boolean; }
export interface FilterAndOrNode { op: 'and' | 'or'; children: FilterNode[]; }
export interface FilterNotNode { op: 'not'; child: FilterNode; }
export type FilterNode = FilterLeafNode | FilterAndOrNode | FilterNotNode;
export function isFilterLeafNode(node: FilterNode): node is FilterLeafNode { return typeof node === 'object' && node !== null && 'field' in node && 'operator' in node; }
export function isFilterAndOrNode(node: FilterNode): node is FilterAndOrNode { return typeof node === 'object' && node !== null && 'op' in node && ((node as any).op === 'and' || (node as any).op === 'or') && Array.isArray((node as any).children); }
export function isFilterNotNode(node: FilterNode): node is FilterNotNode { return typeof node === 'object' && node !== null && 'op' in node && (node as any).op === 'not' && 'child' in node; }

export interface ScanStep { id: string; type: 'scan'; root_ids: number[]; subpath?: string; }
export interface FilterStep { id: string; type: 'filter'; filter: FilterNode; }
export interface RenameStep { id: string; type: 'rename'; pattern: string; replacement: string; }
export interface MoveStep { id: string; type: 'move'; destination_root_id: number; destination_subpath?: string; }
export interface TouchStep { id: string; type: 'touch'; mtime_ns: number | null; touch_now: boolean; }
export interface QuarantineStep { id: string; type: 'quarantine'; reason: string; }

export interface OrganizerDirectoryDepthRule {
  enabled: boolean; rename_from_depth: number;
}
export interface OrganizerFileNumberingRule {
  enabled: boolean; start: number; padding: number; sort: 'natural_name'; extension_mode: 'preserve';
}
export interface OrganizerLatestChildPrefixRule {
  enabled: boolean; prefix: string; timestamp: 'mtime_ns';
}
export interface OrganizerSingleChildWrapperCollapseRule {
  enabled: boolean; wrapper_depth: 2; child_type: 'directory';
}
export interface OrganizerAdvancedRules {
  version: 1;
  directory_depth: OrganizerDirectoryDepthRule;
  file_numbering: OrganizerFileNumberingRule;
  latest_child_prefix: OrganizerLatestChildPrefixRule;
  single_child_wrapper_collapse: OrganizerSingleChildWrapperCollapseRule;
}

export interface OrganizerProfileSnapshot {
  name: string; description?: string | null; root?: string | null; recursive?: boolean;
  image_extensions?: string[]; video_extensions?: string[]; rename_template?: string;
  statistics_template?: string; preserve_tags?: string[]; cleanup_patterns?: string[];
  numbering_mode?: 'none' | 'sequential'; numbering_start?: number; numbering_padding?: number;
  mtime_mode?: 'none' | 'ordered'; mtime_delay_seconds?: number;
  advanced_rules?: OrganizerAdvancedRules;
}
export const CANONICAL_ORGANIZER_SNAPSHOT_DEFAULTS: OrganizerProfileSnapshot = {
  name: '', description: '', root: '', recursive: false,
  image_extensions: ['jpg', 'jpeg', 'png', 'webp'], video_extensions: ['mp4', 'mov', 'mkv'],
  rename_template: '{name}', statistics_template: '[{images}P {videos}V {size}]', preserve_tags: [], cleanup_patterns: [],
  numbering_mode: 'none', numbering_start: 1, numbering_padding: 3, mtime_mode: 'none', mtime_delay_seconds: 2.0,
  advanced_rules: {
    version: 1,
    directory_depth: { enabled: false, rename_from_depth: 2 },
    file_numbering: { enabled: false, start: 1, padding: 3, sort: 'natural_name', extension_mode: 'preserve' },
    latest_child_prefix: { enabled: false, prefix: 'New ', timestamp: 'mtime_ns' },
    single_child_wrapper_collapse: { enabled: false, wrapper_depth: 2, child_type: 'directory' },
  },
};
export interface OrganizeStep { id: string; type: 'organize'; profile_snapshot: OrganizerProfileSnapshot; }
export interface DedupeStep { id: string; type: 'dedupe'; scorer_config: DedupeScorerConfig; }
export interface SingleChildWrapperCollapseStep { id: string; type: 'single_child_wrapper_collapse'; root_id: number; subpath?: string; }

export type WorkflowStep = ScanStep | FilterStep | RenameStep | MoveStep | TouchStep | QuarantineStep | OrganizeStep | DedupeStep | SingleChildWrapperCollapseStep;
export type WorkflowStepType = 'scan' | 'filter' | 'rename' | 'move' | 'touch' | 'quarantine' | 'organize' | 'dedupe' | 'single_child_wrapper_collapse';
export type WorkflowMode = 'file' | 'organizer' | 'dedupe' | 'utility';
export interface WorkflowDefinition { schema_version: 1; mode: WorkflowMode; steps: WorkflowStep[]; }

export interface WorkflowListItem { id: number; name: string; description: string; current_revision: number; is_builtin: boolean; mode: WorkflowMode; created_by_user_id: number | null; archived_at: string | null; created_at: string; updated_at: string; }
export interface WorkflowResponse { id: number; name: string; description: string; current_revision: number; is_builtin: boolean; created_by_user_id: number | null; archived_at: string | null; created_at: string; updated_at: string; definition?: WorkflowDefinition; definition_sha256?: string; }
export interface WorkflowRevisionResponse { revision: number; definition_sha256: string; definition: WorkflowDefinition; created_at: string; created_by_user_id: number | null; }
export type WorkflowRevisionRetentionReason = 'current' | 'plan' | 'schedule' | 'run';
export interface WorkflowRevisionCleanupPreview {
  current_revision: number;
  removable_revisions: number[];
  retained: { revision: number; reasons: WorkflowRevisionRetentionReason[] }[];
}
export interface WorkflowRevisionCleanupRequest {
  expected_current_revision: number;
  expected_revisions: number[];
}
export interface WorkflowRevisionCleanupResponse { deleted_revisions: number[]; }
export interface WorkflowCreateRequest { name: string; description?: string; definition: WorkflowDefinition; }
export interface WorkflowUpdateRequest { expected_current_revision: number; name?: string; description?: string; definition?: WorkflowDefinition; }
export interface WorkflowRollbackRequest { target_revision: number; expected_current_revision: number; }

export interface WorkflowPreviewItem { source_path: string; target_path?: string | null; operation: string; mtime_ns?: number | null; changed: boolean; metadata: Record<string, any>; }
export interface WorkflowUtilityCandidate {
  candidate_id: string; wrapper_path: string; child_path?: string | null; target_path?: string | null;
  state: string; selectable: boolean; selected: boolean; capability_reason?: string | null;
  wrapper_device?: number | null; wrapper_inode?: number | null; child_device?: number | null; child_inode?: number | null;
  child_object_type?: 'file' | 'directory' | 'special' | null;
}
export interface WorkflowUtilitySummary {
  utility_action: 'single_child_wrapper_collapse'; scope_path: string; candidate_count: number; ready_count: number;
  candidates: WorkflowUtilityCandidate[]; selected_candidate_ids: string[];
}
export interface WorkflowOrganizerSummary {
  preview_digest?: string | null;
  source_snapshot_digest?: string | null;
  config_digest?: string | null;
  summary: {
    total_directories?: number;
    changed_directories?: number;
    conflicts?: number;
    total_bytes?: number;
    advanced_changes?: number;
    file_rename_candidates?: number;
    wrapper_candidates?: number;
    structural_required?: boolean;
    [key: string]: any;
  };
  advanced_enabled: boolean;
  structural_required: boolean;
}
export interface WorkflowPreviewRequest {
  revision?: number; runtime_inputs?: { root_ids?: number[]; scan_job_id?: number; directory?: string; [key: string]: any; };
  utility_directory?: string;
  utility_index_job_id?: string;
  root_ids?: number[]; page?: number; page_size?: number; only_changed?: boolean;
}
export interface WorkflowFileSummary { directory: string; operation_counts: Record<string, number>; }
export interface WorkflowPreviewResponse {
  workflow_id: number; revision: number; workflow_revision: number; definition_sha256: string; workflow_mode?: WorkflowMode;
  preview_source: 'index' | 'organizer-live-readonly' | 'completed-scan-readonly-safety' | 'utility-live-readonly';
  live_filesystem_verified: boolean; compile_digest: string; matched_count: number; matched_bytes: number; planned_operations_count: number;
  page: number; page_size: number; total_pages: number; items: WorkflowPreviewItem[];
  file_summary?: WorkflowFileSummary | null;
  dedupe_summary?: DedupeSummary | null; utility_summary?: WorkflowUtilitySummary | null; organizer_summary?: WorkflowOrganizerSummary | null;
}
export interface WorkflowQuickRunRequest {
  revision: number; directory: string; expected_compile_digest: string; request_id: string;
  selected_candidate_ids?: string[];
  utility_index_job_id?: string;
}
export interface WorkflowQuickRunResponse { job_id: string; }
export interface WorkflowQuickRunIndexRequest {
  revision: number; directory: string; index_directory: string;
  utility_recovery?: true;
}
export interface WorkflowQuickRunIndexResponse { job_id: string; index_directory: string; }

export interface WorkflowQuickRunFailure {
  id: string;
  sequence: number;
  operation: string;
  source: string;
  target: string | null;
  reason: string | null;
}

export interface WorkflowQuickRunResult {
  plan_id: string;
  execution_job_id: string;
  outcome: 'completed' | 'partial' | 'failed' | 'cancelled';
  moved_count: number;
  renamed_count: number;
  other_completed_count: number;
  skipped_count: number;
  failed_count: number;
  unprocessed_count: number;
  failure_reason: string | null;
  result_directory: string | null;
  failed_items: WorkflowQuickRunFailure[];
  page: number;
  page_size: number;
}
export interface WorkflowGeneratePlanRequest {
  expected_compile_digest: string; expected_preview_digest?: string; revision?: number;
  runtime_inputs?: { root_ids?: number[]; scan_job_id?: number; [key: string]: any; };
  root_ids?: number[]; selected_candidate_ids?: string[]; plan_name?: string;
}
export interface WorkflowGeneratePlanResponse { plan_id: number; plan_name: string; status: string; expected_changes: number; compile_digest: string; }

export interface PlanRebuildPreviewRequest { page?: number; page_size?: number; only_changed?: boolean; }
export interface PlanRebuildPreviewResponse {
  source_plan_id: number; workflow_id: number; workflow_revision: number; definition_sha256: string; workflow_mode?: WorkflowMode;
  runtime_inputs: { root_ids?: number[]; scan_job_id?: number; root_id?: number; subpath?: string; [key: string]: any; };
  preview_source: 'index' | 'organizer-live-readonly' | 'completed-scan-readonly-safety' | 'utility-live-readonly';
  live_filesystem_verified: boolean; compile_digest: string; matched_count: number; matched_bytes: number; planned_operations_count: number;
  page: number; page_size: number; total_pages: number; items: WorkflowPreviewItem[]; dedupe_summary?: DedupeSummary | null; utility_summary?: WorkflowUtilitySummary | null; organizer_summary?: WorkflowOrganizerSummary | null;
}
export interface PlanRebuildRequest { expected_compile_digest: string; plan_name?: string; }
export interface PlanRebuildResponse { id: number; plan_id: number; name: string; status: string; rebuild_of_plan_id: number; expected_changes: number; compile_digest: string; }

export interface WorkflowPlanMetadata {
  source: 'workflow'; workflow_id: number; workflow_name?: string; workflow_revision: number; workflow_mode?: WorkflowMode;
  scan_job_id?: number; definition_sha256: string; compile_digest: string;
  runtime_inputs: { root_ids?: number[]; scan_job_id?: number; root_id?: number; subpath?: string; [key: string]: any; };
  compile_context?: Record<string, any>; matched_count?: number; matched_bytes?: number; rebuild_of_plan_id?: number; rebuild_source_status?: string; created_by_user_id?: number | null;
}

export function isWorkflowPlanMetadata(metadata: unknown): metadata is WorkflowPlanMetadata {
  if (!metadata) return false;
  let m = metadata;
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch { return false; } }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  const obj = m as Record<string, any>;
  if (obj.source !== 'workflow') return false;
  if (typeof obj.workflow_id !== 'number' || !Number.isInteger(obj.workflow_id) || obj.workflow_id <= 0) return false;
  if (typeof obj.workflow_revision !== 'number' || !Number.isInteger(obj.workflow_revision) || obj.workflow_revision <= 0) return false;
  const hex64Regex = /^[0-9a-fA-F]{64}$/;
  if (typeof obj.definition_sha256 !== 'string' || !hex64Regex.test(obj.definition_sha256)) return false;
  if (typeof obj.compile_digest !== 'string' || !hex64Regex.test(obj.compile_digest)) return false;
  if (!obj.runtime_inputs || typeof obj.runtime_inputs !== 'object' || Array.isArray(obj.runtime_inputs)) return false;

  if (obj.workflow_mode === 'dedupe') {
    if (typeof obj.scan_job_id !== 'number' || !Number.isInteger(obj.scan_job_id) || obj.scan_job_id <= 0) return false;
    if (typeof obj.runtime_inputs.scan_job_id !== 'number' || !Number.isInteger(obj.runtime_inputs.scan_job_id) || obj.runtime_inputs.scan_job_id <= 0) return false;
    return obj.scan_job_id === obj.runtime_inputs.scan_job_id;
  }

  if (obj.workflow_mode === 'utility') {
    if (obj.scan_job_id !== undefined || obj.runtime_inputs.scan_job_id !== undefined || obj.runtime_inputs.root_ids !== undefined) return false;
    if (typeof obj.runtime_inputs.root_id !== 'number' || !Number.isInteger(obj.runtime_inputs.root_id) || obj.runtime_inputs.root_id <= 0) return false;
    return obj.runtime_inputs.subpath === undefined || typeof obj.runtime_inputs.subpath === 'string';
  }

  if (obj.scan_job_id !== undefined || obj.runtime_inputs.scan_job_id !== undefined) return false;
  return Array.isArray(obj.runtime_inputs.root_ids) && obj.runtime_inputs.root_ids.length > 0 && obj.runtime_inputs.root_ids.every((id: any) => typeof id === 'number' && Number.isInteger(id) && id > 0);
}
