import { api } from './client';
import { DirectoryListResponse, FavoritePath, RecentPath, User } from '../types';
import type { TaskStatus } from '../types/task';

export interface DirectoryOverview {
  images: number;
  videos: number;
  files: number;
  total_bytes: number;
}

export interface DirectoryPathMatch {
  path: string;
  root: string;
  alias: string | null;
}

interface DirectoryTaskSummary {
  job_id: string;
  directory: string;
  name: string;
  created_at: string;
  status: TaskStatus | 'partial';
  pending_count: number | null;
}

export type DirectoryRecentTask = DirectoryTaskSummary & (
  { kind: 'media-organizer-batch' } | { kind: 'workflow-quick-run'; revision: number }
);

/** Directory history belongs to the signed-in account; each recent list also has its own limit. */
export function directoryHistoryKey(kind: 'favorites' | 'recent', userId: User['id'] | undefined, limit?: number) {
  const owner = ['filesystem', kind, userId ?? null] as const;
  return limit === undefined ? owner : [...owner, limit] as const;
}

export const filesystemApi = {
  /** Obtain only the copyable spellings of the inspected entry, preserving its exact name. */
  pathFormats: (path: string) => api.get<{ container_path: string; nas_path: string | null }>(
    '/api/filesystem/path-formats?' + new URLSearchParams({ path }),
  ),

  /** Resolve a pasted path inside the server's mounts and the picker's optional narrower scope. */
  resolveDirectory: (path: string, scope?: string) => {
    const params = new URLSearchParams({ path });
    if (scope) params.set('scope', scope);
    return api.get<{ matches: DirectoryPathMatch[] }>(`/api/filesystem/resolve-directory?${params}`);
  },

  listDirectory: (
    path?: string,
    directoriesOnly: boolean = true,
    page: number = 1,
    pageSize: number = 100,
    search?: string,
  ) => {
    const params = new URLSearchParams();
    if (path && path.trim()) {
      params.append('path', path);
    }
    params.append('directories_only', String(directoriesOnly));
    params.append('page', String(page));
    params.append('page_size', String(pageSize));
    if (search && search.trim()) {
      params.append('search', search.trim());
    }
    return api.get<DirectoryListResponse>(`/api/filesystem/list?${params.toString()}`);
  },

  /** Fetch an optional, bounded summary for the selected directory. */
  directoryOverview: (path: string) => {
    const params = new URLSearchParams({ path });
    return api.get<{ overview: DirectoryOverview | null }>(`/api/filesystem/directory-overview?${params}`);
  },

  /** Fetch the latest execution whose directory is within the inspected directory. */
  directoryRecentTask: (path: string) => {
    const params = new URLSearchParams({ path });
    return api.get<{ task: DirectoryRecentTask | null }>(`/api/filesystem/directory-recent-task?${params}`);
  },

  listFavorites: () => {
    return api.get<{ items: FavoritePath[] }>('/api/filesystem/favorites');
  },

  addFavorite: (path: string, label?: string) => {
    return api.post<FavoritePath>('/api/filesystem/favorites', { path, label });
  },

  deleteFavorite: (id: number) => {
    return api.delete<{ status: string; deleted_id: number }>(`/api/filesystem/favorites/${id}`);
  },

  listRecent: (limit: number = 20) => {
    return api.get<{ items: RecentPath[] }>(`/api/filesystem/recent?limit=${limit}`);
  },

  recordRecent: (paths: string[]) => {
    return api.post<{ items: RecentPath[] }>('/api/filesystem/recent', { paths });
  },
};
