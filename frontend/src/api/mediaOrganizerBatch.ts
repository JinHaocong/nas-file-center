import { requestResponse } from './request';
import { api, readApiErrorResponse } from './client';
import type { TaskProgress, TaskStatus } from '../types/task';
import { isSqliteId } from '../utils/sqliteId';

export type OrganizerJobId = string;
type MediaKind = 'P' | 'V' | 'Other';
type MediaUnitStatus = 'ready' | 'blocked' | 'already_organized' | 'skipped' | 'needs_assignment';
export type MediaPreviewFilter = MediaUnitStatus | 'all';
export type MediaBatchOutcome = 'success' | 'skipped' | 'conflict' | 'failed';
export type MediaBatchResultFilter = MediaBatchOutcome | 'all';

interface OrganizerJobReceipt {
  job_id: OrganizerJobId;
  status: TaskStatus;
}

interface OrganizerJob extends OrganizerJobReceipt {
  selection: string;
  error: string | null;
  progress: Omit<TaskProgress, 'percent'>;
}

interface Page {
  page: number;
  page_size: number;
}

interface OrganizerReportPage extends Page {
  filtered_total: number;
}

interface MediaPreviewConflict {
  reason: string;
  target?: string;
  directory?: string;
  existing?: string[];
}

type OrganizerMappingKind = MediaKind | 'Directory';

export interface DirectoryFlow {
  source: string;
  target: string;
  counts: Partial<Record<OrganizerMappingKind, number>>;
}

export interface DirectoryFlowReport {
  unit: string;
  relations: DirectoryFlow[];
  too_many_relations: boolean;
}

export interface MediaBatchPreviewUnit {
  unit: string;
  status: MediaUnitStatus;
  reason: string | null;
  operation?: string | null;
  totals: Record<MediaKind, number>;
  total_bytes?: number;
  groups: Array<{ name: string; destination: string; count: number; bytes: number; kind?: MediaKind }>;
  /** The planner persisted these decisions when it created the preview. Older reports omit them. */
  bucket_rule?: { mode: 'type_and_capacity'; limits: { P: number; V: number } }
    | { mode: 'preserve_numbered_groups' | 'lift_existing_buckets' };
  sample_moves?: Array<{ source: string; target: string; kind: OrganizerMappingKind; bytes: number }>;
  needed_moves: number;
  renamed_count: number;
  wrapper_cleanup_count?: number;
  wrapper_cleanup_paths?: string[];
  preserved_directory_paths?: string[];
  recycle_reason?: 'url_shortcut' | 'links_only' | 'promotion' | 'text_file';
  total_proposals: number;
  mapping_id: string | null;
  mapping_cursor?: string;
  loose_id?: string;
  contents_cursor?: string;
  conflicts: MediaPreviewConflict[];
}

export interface MediaBatchScanProgress {
  phase: 'preparing' | 'attachments' | 'semantic' | 'luolcy' | 'writing';
  directory?: string;
  directories_scanned: number;
  files_count: number;
  ready_count: number;
  blocked_count: number;
  needs_assignment_count: number;
  already_organized_count: number;
  recycle_count: number;
}

export interface MediaBatchPreview extends OrganizerJob, OrganizerReportPage {
  batch_job_id?: OrganizerJobId | null;
  started_at?: string | null;
  heartbeat_at?: string | null;
  scan_progress?: MediaBatchScanProgress | null;
  execution_enabled: boolean;
  units: MediaBatchPreviewUnit[];
  summary: {
    unit_count: number;
    ready_count: number;
    blocked_count: number;
    already_organized_count: number;
    skipped_count: number;
    needs_assignment_count?: number;
    file_count: number;
    totals?: Record<MediaKind, number>;
    total_bytes?: number;
    needed_moves: number;
    renamed_count: number;
    wrapper_cleanup_count?: number;
    recycle_count?: number;
  } | null;
}

interface MediaMappingPage extends Page {
  total_moves: number;
  moves: Array<{ source: string; target: string; kind: OrganizerMappingKind; bytes: number }>;
}

export interface MediaCurrentEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  kind?: string;
}

interface MediaCurrentEntriesPage extends Page {
  unit: string;
  directory: string;
  items: MediaCurrentEntry[];
  total: number;
  read_only: true;
}

interface MediaLooseFilesPage extends Page {
  job_id: OrganizerJobId;
  loose_id: string;
  author: string;
  total_files: number;
  packages: string[];
  files: Array<{ source: string; kind: MediaKind; bytes: number }>;
  read_only: true;
}

interface MediaLooseAssignmentRequest {
  sources: string[];
  package_name: string;
  new_package: boolean;
}

interface MediaLooseAssignmentDraft {
  plan_id: string;
  status: 'draft';
  expected_changes: number;
}

export interface MediaBatchResult extends OrganizerJob, OrganizerReportPage {
  results_archived?: boolean;
  finished_at?: string | null;
  preview_job_id: OrganizerJobId;
  report_cleanup_status?: 'pending' | 'released' | 'missing';
  summary: Record<`${MediaBatchOutcome}_count`, number>;
  organized_months?: MediaOrganizedMonth[];
  items: MediaBatchResultItem[];
}

export interface MediaOrganizedDay {
  date: string;
  directory: string;
  unit_count: number;
}

export interface MediaOrganizedMonth {
  kind: 'luolcy' | 'other';
  month: string;
  directory: string;
  unit_count: number;
  days: MediaOrganizedDay[];
}

export type MediaRescanChange = 'new' | 'kept' | 'resolved';
export type MediaRescanFilter = 'all' | MediaRescanChange;

export interface MediaRescanItem {
  unit: string;
  change: MediaRescanChange;
  reason: string | null;
  source_path?: string;
  target_path?: string;
}

export interface MediaRescanReport extends OrganizerReportPage {
  selection: string;
  previous_finished_at: string;
  current_finished_at: string;
  counts: Record<MediaRescanChange, number>;
  items: MediaRescanItem[];
}

export interface MediaBatchResultItem {
  unit: string;
  status: MediaBatchOutcome;
  reason?: string | null;
  operation?: string;
  target_path?: string;
}

export interface MediaConflictEntry {
  name: string;
  path: string;
  type: 'directory' | 'file';
  kind?: string;
  bytes?: number;
}

export type ConflictImageSide = 'source' | 'target';

export interface MediaBatchConflict {
  unit: string;
  source: MediaConflictEntry | null;
  target: MediaConflictEntry | null;
  target_path: string | null;
  target_directory: string | null;
  position: number;
  total: number;
  previous_unit: string | null;
  next_unit: string | null;
  can_recheck: boolean;
  read_only: true;
}

export interface MediaBatchConflictRecheck extends MediaBatchConflict {
  status: MediaBatchPreviewUnit['status'];
  reason?: string | null;
}

const base = '/api/media-organizer';

/** Fetch the server-resolved image for one exact report side. */
export async function loadConflictImage(jobId: OrganizerJobId, unit: string, side: ConflictImageSide, signal: AbortSignal) {
  const query = new URLSearchParams({ unit, side });
  const response = await requestResponse(`${base}/batches/${jobId}/conflict/image?${query}`, { credentials: 'same-origin', signal });
  if (!response.ok) throw await readApiErrorResponse(response);
  if (response.headers.get('content-type')?.split(';', 1)[0] !== 'image/jpeg') throw new Error('无法读取图片');
  const width = Number(response.headers.get('x-image-width'));
  const height = Number(response.headers.get('x-image-height'));
  return {
    blob: await response.blob(),
    dimensions: width > 0 && height > 0 ? `${width} × ${height}` : '',
    format: response.headers.get('x-image-format') ?? '',
  };
}

/** Accept one exact, positive SQLite WorkJob ID without a numeric conversion. */
export function organizerJobId(params: URLSearchParams, key: string): OrganizerJobId | null {
  const values = params.getAll(key);
  if (values.length !== 1) return null;
  const [id] = values;
  return isSqliteId(id) ? id : null;
}

/** Keep pagination parameters consistent across preview, mapping, and result reads. */
function pagination(page: number, pageSize: number) {
  return new URLSearchParams({ page: String(page), page_size: String(pageSize) });
}

export const mediaOrganizerBatchApi = {
  /** Queue a read-only recursive scan of the selected directory. */
  startPreview: (selection: string) =>
    api.post<OrganizerJobReceipt>(`${base}/previews`, { selection, batch_flow: true }),
  /** Read one page of the scope preview. */
  getPreview: (id: OrganizerJobId, page: number, pageSize: number, status: MediaPreviewFilter) => {
    const query = pagination(page, pageSize);
    query.set('status_filter', status);
    return api.get<MediaBatchPreview>(`${base}/previews/${id}?${query}`);
  },
  /** Read a single live directory, bound to the already-organized row that opened it. */
  getCurrentEntries: (id: OrganizerJobId, unit: string, cursor: string, directory: string, page: number, pageSize: number) => {
    const query = pagination(page, pageSize);
    query.set('unit', unit);
    query.set('cursor', cursor);
    query.set('directory', directory);
    return api.get<MediaCurrentEntriesPage>(`${base}/previews/${id}/entries?${query}`);
  },
  /** Read a complete per-unit mapping, one page at a time. */
  getMapping: (id: OrganizerJobId, mappingId: string, page: number, pageSize: number) =>
    api.get<MediaMappingPage>(
      `${base}/previews/${id}/mappings/${encodeURIComponent(mappingId)}?${pagination(page, pageSize)}`,
    ),
  /** Read one selected unit's directory-to-directory counts from its complete stored mapping. */
  getDirectoryFlows: (id: OrganizerJobId, unit: string, cursor: string) =>
    api.get<DirectoryFlowReport>(`${base}/previews/${id}/directory-flows?${new URLSearchParams({ unit, cursor })}`),
  /** Read the files directly inside one author directory and its existing package choices. */
  getLooseFiles: (id: OrganizerJobId, looseId: string, page: number, pageSize: number) =>
    api.get<MediaLooseFilesPage>(
      `${base}/previews/${id}/loose-files/${encodeURIComponent(looseId)}?${pagination(page, pageSize)}`,
    ),
  /** Create a plan draft for exactly the selected sources and one same-author package. */
  createAssignmentDraft: (id: OrganizerJobId, looseId: string, payload: MediaLooseAssignmentRequest) =>
    api.post<MediaLooseAssignmentDraft>(
      `${base}/previews/${id}/loose-files/${encodeURIComponent(looseId)}/assignments`, payload,
    ),
  /** Confirm all ready units bound to the reviewed preview. */
  startBatch: (previewId: OrganizerJobId) =>
    api.post<OrganizerJobReceipt>(`${base}/previews/${previewId}/batches`, {}),
  /** Read the durable progress and paginated outcomes of one batch. */
  getBatch: (id: OrganizerJobId, page: number, pageSize: number,
    status: MediaBatchResultFilter = 'all', dateDirectory?: string) => {
    const query = pagination(page, pageSize);
    if (status !== 'all') query.set('status_filter', status);
    if (dateDirectory) query.set('date_directory', dateDirectory);
    return api.get<MediaBatchResult>(`${base}/batches/${id}?${query}`);
  },
  /** Compare the original execution with a newer preview of the same directory. */
  getRescan: (batch: OrganizerJobId, preview: OrganizerJobId, filter: MediaRescanFilter, page: number,
    pageSize: number, previousPreview?: OrganizerJobId) => {
    const query = pagination(page, pageSize);
    query.set('preview_job_id', preview);
    if (previousPreview) query.set('previous_preview_job_id', previousPreview);
    if (filter !== 'all') query.set('change_filter', filter);
    return api.get<MediaRescanReport>(`${base}/batches/${batch}/rescan?${query}`);
  },
  /** Compare one recorded conflict with the current files in its unit. */
  getConflict: (id: OrganizerJobId, unit: string) =>
    api.get<MediaBatchConflict>(`${base}/batches/${id}/conflict?${new URLSearchParams({ unit })}`),
  /** Recheck one unit without submitting any new file operations. */
  recheckConflict: (id: OrganizerJobId, unit: string) =>
    api.post<MediaBatchConflictRecheck>(`${base}/batches/${id}/conflict/recheck`, { unit }),
};
