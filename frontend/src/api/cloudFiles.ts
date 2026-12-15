import { api } from './client';
import type { PikParallel } from './pikpak';

export type CloudFileProvider = 'openlist' | 'rclone' | 'pikpak';
export type CloudTransferStatus = 'submitting' | 'queued' | 'running' | 'cancel_requested' |
  'cancelled' | 'completed' | 'failed' | 'unknown';

export interface CloudFileService {
  enabled: boolean;
  name?: string | null;
  web_url?: string | null;
}

export interface CloudFilesConfiguration {
  enabled: boolean;
  writable: boolean;
  local_root: string | null;
  openlist: CloudFileService;
  rclone: CloudFileService;
  pikpak?: CloudFileService;
}

export interface CloudEntry {
  name: string;
  kind: 'directory' | 'file';
  size: number | null;
}

export interface CloudTransferFile {
  name: string;
  status: CloudTransferStatus;
  progress: number | null;
  bytes: number | null;
  total_bytes: number | null;
  speed: number | null;
  speed_estimated?: boolean;
  error?: string | null;
  skipped?: boolean;
}

export interface NewCloudTransfer {
  provider: CloudFileProvider;
  remote?: string;
  /** Bind the selected entries to the same PikPak authorization that listed them. */
  connection_id?: string;
  path: string;
  names: string[];
  destination: string;
}

export interface CloudTransfer extends Omit<NewCloudTransfer, 'remote'> {
  id: string;
  remote: string | null;
  status: CloudTransferStatus;
  progress: number | null;
  speed: number | null;
  speed_estimated?: boolean;
  bytes?: number | null;
  total_bytes?: number | null;
  error: string | null;
  created_at: string;
  native_ids: string[];
  files: CloudTransferFile[];
  can_cancel: boolean;
  can_delete: boolean;
  can_retry?: boolean;
  total_files?: number | null;
  completed_files?: number;
  queue_position?: number | null;
  running_files?: CloudTransferFile[];
  is_directory?: boolean;
  proxy?: string;
  skipped_names?: string[];
  completion_statistics?: { files: number; bytes: number };
  /** Existing NAS directory confirmed from the native receipt and mount mapping. */
  destination_directory?: string;
  verification?: {
    source_id: string;
    remote_root: string;
    local_root: string;
  } | null;
}

export interface CloudTransfers {
  items: CloudTransfer[];
  pikpak?: PikParallel;
  errors?: Partial<Record<CloudFileProvider, string>>;
}

export type CloudCopySubmission = (CloudTransfer & { submitted_count?: number }) | {
  native_ids: [];
  submitted_count: 0;
  skipped_names: string[];
};

const endpoint = '/api/cloud-files';
const transfers = endpoint + '/transfers';

/** Browse and manage native transfers through the File Center session. */
export const cloudFilesApi = {
  configuration: () => api.get<CloudFilesConfiguration>(endpoint + '/configuration'),
  remotes: () => api.get<{ items: { name: string }[] }>(endpoint + '/rclone/remotes'),
  entries: (provider: CloudFileProvider, remote: string | undefined, path: string, connectionId?: string) => {
    const query = new URLSearchParams({ provider, path });
    if (remote !== undefined) query.set('remote', remote);
    if (provider === 'pikpak' && connectionId) query.set('connection_id', connectionId);
    return api.get<{ items: CloudEntry[] }>(endpoint + '/entries?' + query);
  },
  start: (request: NewCloudTransfer) => api.post<CloudCopySubmission>(transfers, request),
  list: () => api.get<CloudTransfers>(transfers),
  detail: (id: string) => api.get<CloudTransfer>(transfers + '/' + encodeURIComponent(id)),
  retry: (id: string) => api.post<CloudCopySubmission>(transfers + '/' + encodeURIComponent(id) + '/retry'),
  cancel: (id: string, waitingOnly = false) => api.post<CloudTransfer>(
    transfers + '/' + encodeURIComponent(id) + '/cancel' + (waitingOnly ? '?waiting_only=true' : ''),
  ),
  remove: (id: string) => api.delete<{ deleted: true }>(transfers + '/' + encodeURIComponent(id)),
};
