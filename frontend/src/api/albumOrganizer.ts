import { api } from './client';
import type { TaskProgress, TaskStatus } from '../types/task';

const base = '/api/media-organizer/albums';

export type AlbumMediaKind = 'P' | 'V' | 'live' | 'Other';

export interface AlbumBucket {
  name: string;
  kind: AlbumMediaKind;
  existing_count: number;
  added_count: number;
  first_number: number | null;
  last_number: number | null;
  is_new: boolean;
}

export interface AlbumMonth {
  month: string;
  photos: number;
  videos: number;
  live_pairs: number;
  other: number;
  file_count: number;
  review_count: number;
  buckets: AlbumBucket[];
}

export interface AlbumIssue {
  name: string;
  source: string;
  month: string | null;
  code: string;
  reason: string;
  message: string;
}

interface AlbumReceipt {
  job_id: string;
  status: TaskStatus;
}

export interface AlbumJob extends AlbumReceipt {
  root: string;
  inbox: string;
  error: string | null;
  progress: Omit<TaskProgress, 'percent'>;
}

export interface AlbumPreview extends AlbumJob {
  execution_enabled: boolean;
  batch_job_id: string | null;
  summary: {
    scanned_files: number;
    ready_files: number;
    live_pairs: number;
    review_files: number;
  } | null;
  months: AlbumMonth[];
  issues: AlbumIssue[];
}

export interface AlbumBatch extends AlbumJob {
  preview_job_id: string;
  months: string[];
}

export interface AlbumMapping {
  source: string;
  target: string;
  kind: AlbumMediaKind;
  pair_id: string | null;
}

export interface AlbumMappingPage {
  items: AlbumMapping[];
  total: number;
  page: number;
  page_size: number;
}

export const albumOrganizerApi = {
  startPreview: (root: string) => api.post<AlbumReceipt>(base + '/previews', { root }),
  getPreview: (id: string) => api.get<AlbumPreview>(base + '/previews/' + id),
  getMapping: (id: string, month: string, page: number, pageSize: number) => {
    const query = new URLSearchParams({ month, page: String(page), page_size: String(pageSize) });
    return api.get<AlbumMappingPage>(base + '/previews/' + id + '/mapping?' + query);
  },
  execute: (id: string, months: string[]) => api.post<AlbumReceipt>(base + '/previews/' + id + '/execute', { months }),
  getBatch: (id: string) => api.get<AlbumBatch>(base + '/batches/' + id),
};
