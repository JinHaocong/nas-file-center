import { api } from './client';
import type { TaskStatus } from '../types/task';

export interface Scan {
  name: string;
  mode: 'compare' | 'within';
  kind: 'all' | 'image' | 'video';
  incoming: string;
  library: string;
}

export interface ScanJob extends Scan {
  id: string;
  status: TaskStatus;
  created_at: string;
  error: string | null;
  progress: {
    current: number;
    total: number;
    phase: string;
    message: string;
    cached: number;
    pair_current?: number;
    pair_total?: number;
    pair_cached?: number;
    shared_decodes?: number;
    unpaired?: number;
    unreadable?: number;
  };
  skipped: number;
  execution_enabled: boolean;
}

export interface Entry {
  id: string;
  /** These stay stable when a previous review leaves a smaller group. */
  letter?: string;
  match_id?: string;
  /** Distinct file content with the same rendered pixels as its representative. */
  byte_id?: string;
  name: string;
  path: string;
  folder: string;
  /** Total bytes of both files for a Live Photo. */
  size: number;
  dimensions: string;
  detail: string;
  note: string;
  /** A positive offset means this version starts later than the first version. */
  offset: number;
  duration: number | null;
  visual: number | null;
  audio: number | null;
  /** Direct evidence comparing this version to A. */
  evidence?: string | null;
  protected: boolean;
  preview_url: string;
  thumbnail_url: string;
  motion_url: string | null;
  motion_name: string | null;
}

export type Destination = 'quarantine' | 'zspace';
export interface Decision {
  type: 'plan' | 'keep' | 'ignore' | 'done';
  keep_id: string;
  selected_ids: string[];
  unconfirmed_ids?: string[];
  destination?: Destination;
}
export type Review = Omit<Decision, 'type' | 'destination' | 'unconfirmed_ids'> & {
  type: Exclude<Decision['type'], 'done'> | 'reset';
};

/** Evidence is directional. The right-hand clip starts at offset seconds on the left-hand timeline. */
export interface MediaPair {
  left_id: string;
  right_id: string;
  level: 'exact' | 'high' | 'possible' | 'similar';
  visual: number;
  audio: number | null;
  offset: number;
  evidence: string;
}

export interface Group {
  id: string;
  label: string;
  level: 'exact' | 'high' | 'possible' | 'similar' | 'upgrade' | 'new';
  kind: 'image' | 'video' | 'live';
  evidence: string;
  recommendation: string;
  recommended_id: string;
  versions: Entry[];
  /** Absent on legacy scans, which only compared each version to the first. */
  pairs?: MediaPair[];
  decision: Decision | null;
}

export type Tab = 'check' | 'new' | 'later' | 'record';
export interface ResultsQuery {
  tab: Tab;
  kind: Group['kind'] | 'all';
  level: Exclude<Group['level'], 'new'> | 'all';
  search: string;
  page: number;
  page_size: number;
}

export interface Results {
  items: Group[];
  total: number;
  page: number;
  page_size: number;
  counts: Record<Tab, number>;
  plan_count: number;
  plan_bytes: number;
}

export interface Selection {
  items: Group[];
  count: number;
  bytes: number;
}

export interface Plan {
  id: string;
  status: 'none' | 'draft' | 'frozen' | 'queued' | 'running' | 'completed' | 'failed' | 'uncertain';
  count: number;
  bytes: number;
  job_id: string | null;
  destination: Destination | null;
  zspace_available: boolean;
  error: string | null;
}

export type ScanAction = 'pause' | 'resume' | 'cancel';

const base = '/api/media-dedupe/scans';
const scanUrl = (id: string) => base + '/' + encodeURIComponent(id);

export const mediaDedupeApi = {
  list: () => api.get<{ items: ScanJob[] }>(base),
  start: (scan: Scan) => api.post<ScanJob>(base, scan),
  scan: (id: string) => api.get<ScanJob>(scanUrl(id)),
  control: (id: string, action: ScanAction) => api.post<ScanJob>(scanUrl(id) + '/' + action),
  results: (id: string, query: ResultsQuery) => {
    const params = new URLSearchParams({ ...query, page: String(query.page), page_size: String(query.page_size) });
    return api.get<Results>(scanUrl(id) + '/results?' + params);
  },
  decide: (id: string, groupId: string, decision: Review) =>
    api.put<{ ok: true }>(scanUrl(id) + '/groups/' + encodeURIComponent(groupId) + '/decision', decision),
  selection: (id: string) => api.get<Selection>(scanUrl(id) + '/selection'),
  plan: (id: string) => api.get<Plan>(scanUrl(id) + '/plan'),
  draft: (id: string) => api.post<Plan>(scanUrl(id) + '/plan', {}),
  freeze: (id: string, planId: string) => api.post<Plan>(scanUrl(id) + '/plan/freeze', { plan_id: planId }),
  recheck: (id: string, planId: string) => api.post<Plan>(scanUrl(id) + '/plan/recheck', { plan_id: planId }),
  execute: (id: string, planId: string, destination: Destination) =>
    api.post<Plan>(scanUrl(id) + '/plan/execute', { plan_id: planId, destination, confirm: true }),
};
