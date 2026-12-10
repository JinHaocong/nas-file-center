import type { AlbumMapping, AlbumPreview } from '../api/albumOrganizer';
import type { CloudEntry, CloudFilesConfiguration, CloudTransfer } from '../api/cloudFiles';
import type { DownloadVerificationItem, DownloadVerificationRun, VerificationSource } from '../api/downloadVerification';
import type { AuditEvent, DuplicateGroup, MediaAsset, ScanJob } from '../types';

const date = '2026-12-06T08:30:00Z';
const mtime = Date.parse(date) * 1e6;
const albumRoot = '/data/相册备份';
const archiveRoot = '/data/项目资料';
const photosRoot = '/data/摄影素材';
const coast = photosRoot + '/海岸线随拍';
const verificationRoot = '/data/下载归档';

const scan = {
  id: '411', name: '相册与项目备份重复检查', mode: 'isolate', roots: [albumRoot, archiveRoot], status: 'completed',
  total_groups: 1, total_files_in_groups: 2, reclaimable_bytes: 4_930_000,
  created_at: date, started_at: date, finished_at: date,
} satisfies Omit<ScanJob, 'id'> & { id: string };

const duplicateGroup = {
  id: '351', content_hash: 'a6'.repeat(32), file_size: 4_930_000, member_count: 2, reclaimable_bytes: scan.reclaimable_bytes,
  members: [
    { id: '352', root_id: '51', path: albumRoot + '/2026-12/DSC_0172.jpg', relative_path: '2026-12/DSC_0172.jpg',
      top_level_dir: '2026-12', size: 4_930_000, mtime_ns: mtime },
    { id: '353', root_id: '52', path: archiveRoot + '/拍摄备份/DSC_0172.jpg', relative_path: '拍摄备份/DSC_0172.jpg',
      top_level_dir: '拍摄备份', size: 4_930_000, mtime_ns: mtime },
  ],
} satisfies Omit<DuplicateGroup, 'id' | 'members'> & {
  id: string;
  members: (Omit<DuplicateGroup['members'][number], 'id' | 'root_id'> & { id: string; root_id: string })[];
};

const plan = {
  id: '412', name: '备份副本复核', kind: 'dedupe', status: 'draft', expected_changes: 1,
  expected_reclaim_bytes: scan.reclaimable_bytes, total_items: 1, created_at: date,
};
const planItems = [{
  id: '413', sequence: 1, operation: 'quarantine', source: duplicateGroup.members[1].path,
  keep: duplicateGroup.members[0].path, expected_size: duplicateGroup.file_size, state: 'planned',
}];

const mediaAssets = [
  { id: '361', name: 'DSC_0168.jpg', size: 3_820_000, kind: 'image', verification: 'verified' },
  { id: '362', name: '日落延时.mp4', size: 49_680_000, kind: 'video', verification: 'unverified' },
  { id: '363', name: 'IMG_8201.jpg', size: 3_820_000, kind: 'image', verification: 'baseline' },
] as const;

const cloudConfiguration: CloudFilesConfiguration = {
  enabled: true, writable: false, local_root: verificationRoot,
  openlist: { enabled: true, name: '示例网盘', web_url: null },
  rclone: { enabled: true, web_url: null },
};
const cloudFolders = new Map<string, CloudEntry[]>([
  ['', [
    { name: '海岸线拍摄', kind: 'directory', size: null },
    { name: '交付清单.pdf', kind: 'file', size: 2_600_000 },
  ]],
  ['海岸线拍摄', [
    { name: 'DSC_0168.jpg', kind: 'file', size: 3_820_000 },
    { name: '日落延时.mp4', kind: 'file', size: 49_680_000 },
  ]],
]);
const cloudTransfers: CloudTransfer[] = [{
  id: '414', provider: 'rclone', remote: '示例素材库', path: '', destination: verificationRoot,
  names: ['海岸线拍摄'], status: 'completed', progress: 100, speed: null, error: null,
  created_at: date, native_ids: ['48'], files: [], can_cancel: false, can_delete: false,
  completion_statistics: { files: 2, bytes: 53_500_000 }, destination_directory: verificationRoot,
}];

const verificationSource = {
  id: '416', name: '示例网盘', provider: 'openlist', base_url: 'https://storage.example.invalid',
  username: '演示访客', has_password: false, revision: 1, active: true,
} satisfies Omit<VerificationSource, 'id'> & { id: string };
const verificationRun = {
  id: '415', source_id: verificationSource.id, mode: 'strict_sha256', work_job_id: null, remote_root: '海岸线拍摄',
  local_root: verificationRoot, result: 'DIFFERENT', job_status: 'completed', can_delete: false,
  checked: 2, total: 2, bytes_checked: 53_500_000, error_code: null, created_at: date, finished_at: date,
} satisfies Omit<DownloadVerificationRun, 'id' | 'source_id'> & { id: string; source_id: string };
const verificationItems: DownloadVerificationItem[] = [
  { relative_path: 'DSC_0168.jpg', kind: 'file', status: 'VERIFIED_MATCH', remote_size: 3_820_000, local_size: 3_820_000,
    remote_sha256: 'ac'.repeat(32), local_sha256: 'ac'.repeat(32), reason_code: null },
  { relative_path: '日落延时.mp4', kind: 'file', status: 'HASH_MISMATCH', remote_size: 49_680_000, local_size: 49_680_000,
    remote_sha256: '18'.repeat(32), local_sha256: '81'.repeat(32), reason_code: 'HASH_MISMATCH' },
];
const auditEvents = [{
  id: '417', timestamp: date, operation: 'scan.completed', path: albumRoot, result: 'success', details: { groups: 1 },
}] satisfies (Omit<AuditEvent, 'id'> & { id: string })[];

export const albumDemoId = '431';
const albumEndpoint = '/api/media-organizer/albums/previews/' + albumDemoId;
const albumInbox = albumRoot + '/最近项目';
const albumMonth = '2026-12';
const albumPictures = 'P [2 8.3MiB]';
const albumPreview: AlbumPreview = {
  job_id: albumDemoId, root: albumRoot, inbox: albumInbox, status: 'completed', error: null,
  progress: { current: 5, total: 5, message: '相册扫描完成' }, execution_enabled: false, batch_job_id: null,
  summary: { scanned_files: 5, ready_files: 4, live_pairs: 1, review_files: 1 },
  months: [{
    month: albumMonth, photos: 2, videos: 0, live_pairs: 1, other: 0, file_count: 4, review_count: 1,
    buckets: [
      { name: albumPictures, kind: 'P', existing_count: 0, added_count: 2, first_number: 1, last_number: 2, is_new: true },
      { name: '实况照片', kind: 'live', existing_count: 0, added_count: 2, first_number: 1, last_number: 1, is_new: true },
    ],
  }],
  issues: [{ name: 'IMG_8206.HEIC', source: albumInbox + '/IMG_8206.HEIC', month: albumMonth,
    code: 'missing_live_companion', reason: '实况配对缺失', message: '缺少配对视频，保留在最近项目。' }],
};
const albumMapping: AlbumMapping[] = [
  { source: albumInbox + '/IMG_8202.HEIC', target: albumRoot + '/' + albumMonth + '/' + albumPictures + '/001.heic', kind: 'P', pair_id: null },
  { source: albumInbox + '/IMG_8203.HEIC', target: albumRoot + '/' + albumMonth + '/' + albumPictures + '/002.heic', kind: 'P', pair_id: null },
  { source: albumInbox + '/IMG_8204.HEIC', target: albumRoot + '/' + albumMonth + '/实况照片/001.heic', kind: 'live', pair_id: '1' },
  { source: albumInbox + '/IMG_8204.MOV', target: albumRoot + '/' + albumMonth + '/实况照片/001.mov', kind: 'live', pair_id: '1' },
];

/** Allow the visitor to scan the synthetic album with the existing review UI. */
export function demoAlbumPreview(root: unknown) {
  if (root === albumRoot) return { job_id: albumDemoId, status: 'completed' as const };
  return undefined;
}

/** Slice a small fixture list with the same query keys as its API. */
function page<T>(rows: readonly T[], query: URLSearchParams) {
  const requestedPage = Number(query.get('page'));
  const requestedSize = Number(query.get('page_size'));
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const pageSize = Number.isSafeInteger(requestedSize) && requestedSize > 0 ? Math.min(requestedSize, 500) : 50;
  const start = (page - 1) * pageSize;
  return { items: rows.slice(start, start + pageSize), total: rows.length, page, page_size: pageSize };
}

/** Apply supported media filters to the synthetic ledger. */
function listMedia(query: URLSearchParams) {
  const rows = mediaAssets.map((file, i) => {
    const image = file.kind === 'image';
    const location = i === 2 ? photosRoot + '/待归档' : coast;
    return {
      id: file.id, indexed_path_id: file.id, root_key: location === coast ? coast : photosRoot, path: location + '/' + file.name,
      relative_path: location.slice(photosRoot.length + 1) + '/' + file.name, basename: file.name,
      size: file.size, mtime_ns: mtime, media_kind: file.kind, width: image ? 4032 : 1920, height: image ? 3024 : 1080,
      format: image ? 'JPEG' : 'MP4', date_taken: date, camera: null, orientation: null,
      duration_seconds: image ? null : 28, codec: image ? null : 'h264', bitrate: null, fps: image ? null : 30,
      audio_codec: image ? null : 'aac', integrity_status: 'healthy', integrity_reason_code: null,
      integrity_detail: null, verification_status: file.verification, verification_reason_code: null,
      verification_detail: null, verification_checked_at: date, can_direct_delete: false, probed_at: date,
    } satisfies Omit<MediaAsset, 'id' | 'indexed_path_id'> & { id: string; indexed_path_id: string };
  });
  const filters = ['root_key', 'media_kind', 'integrity_status', 'verification_status'] as const;
  const search = query.get('search')?.trim().toLowerCase();
  return page(rows.filter(row => filters.every(key => !query.get(key) || query.get(key) === row[key]) &&
    (!search || row.path.toLowerCase().includes(search))), query);
}

/** Serve read-only examples for the auxiliary screens on the public demo. */
export function demoBrowse(path: string, query = new URLSearchParams()): unknown {
  switch (path) {
    case '/api/auth/sessions': return { sessions: [] };
    case '/api/cloud-files/configuration': return cloudConfiguration;
    case '/api/cloud-files/rclone/remotes': return { items: [{ name: '示例素材库' }] };
    case '/api/cloud-files/entries': return { items: cloudFolders.get(query.get('path') ?? '') ?? [] };
    case '/api/cloud-files/transfers': return { items: cloudTransfers };
    case '/api/cloud-files/transfers/414': return cloudTransfers[0];
    case '/api/dashboard/summary': return {
      indexed_files: 236, indexed_folders: 17, scan_count: 1, plan_count: 1, duplicate_group_count: 1,
      queued_or_running_jobs: 0, latest_scan_id: scan.id, latest_scan_name: scan.name,
      latest_scan_finished_at: scan.finished_at, latest_reclaimable_bytes: scan.reclaimable_bytes,
    };
    case '/api/data-lifecycle': return { audit_retention_days: 30, updated_at: date };
    case '/api/audit': return page(auditEvents.filter(event => {
      const operation = query.get('operation');
      const search = query.get('query')?.trim().toLowerCase();
      return (!operation || event.operation === operation) && (!search || [event.path, event.operation, event.result].some(value => value.toLowerCase().includes(search)));
    }), query);
    case '/api/audit/retention-preview': return {
      retention_days: 30, enabled: true, cutoff: '2026-11-06T00:00:00Z', total_count: 1, delete_count: 0,
      keep_count: 1, oldest_timestamp: date, newest_timestamp: date,
    };
    case '/api/quarantine/retention-policy': return { quarantine_retention_days: 30 };
    case '/api/database-maintenance': return {
      database: { database_bytes: 32_000_000, wal_bytes: 1_000_000, reusable_bytes: 800_000,
        estimated_reclaimable_bytes: 800_000, wal_retained_limit_bytes: 8_000_000, active_jobs: 0 },
      task_events: { jobs: 2, rows: 24 }, operation_journal: { rows: 0 },
      policy: { automatic: false, task_event_retention_days: 30, operation_journal_retention_days: 90 },
    };
    case '/api/settings/resource-policy': return {
      id: '1', revision: 1, scan_threads: 2, hash_threads: 2, io_limit: 'normal', job_priority: 'normal',
      active_window_enabled: false, active_window_start: null, active_window_end: null, active_window_timezone: null,
      outside_window_mode: 'limited', updated_at: date,
      effective_now: { profile: 'full', effective_thread_cap: 2, inside_active_window: null, resource_jobs_admitted: true },
    };
    case '/api/settings/zspace-authorization': return { status: 'unconfigured' };
    case '/api/scans': return page([scan], query);
    case '/api/scans/411': return scan;
    case '/api/scans/411/groups': return page([duplicateGroup], query);
    case '/api/plans': return page([plan], query);
    case '/api/plans/412': {
      const { items, page: currentPage, page_size } = page(planItems, query);
      return { ...plan, items, page: currentPage, page_size };
    }
    case '/api/plans/412/items': return page(planItems, query);
    case '/api/plans/412/operation-journal': return page([], query);
    case '/api/plans/legacy/summary': return { plan_count: 0, item_count: 0, affected_scan_count: 0 };
    case '/api/download-verifications/configuration': return { configured: true, endpoint: '', mode: 'strict_sha256', read_only: true };
    case '/api/download-verifications/sources': return { items: [verificationSource] };
    case '/api/download-verifications/sources/416/browse': {
      const folder = query.get('path') ?? '';
      return { path: folder, items: (cloudFolders.get(folder) ?? []).filter(item => item.kind === 'directory') };
    }
    case '/api/download-verifications': return page([verificationRun], query);
    case '/api/download-verifications/415/items': return page(verificationItems.filter(item =>
      (!query.has('status') || query.get('status') === item.status) &&
      (query.get('abnormal_only') !== 'true' || item.reason_code)), query);
    case '/api/media': return listMedia(query);
    case '/api/media/summary': return {
      total: 3, image: 2, video: 1, healthy: 3, corrupt: 0, unknown: 0,
      verification_unverified: 1, verification_baseline: 1, verification_verified: 1,
      verification_changed: 0, verification_unknown: 0,
    };
    case albumEndpoint: return albumPreview;
    case albumEndpoint + '/mapping': return page(query.get('month') === albumMonth ? albumMapping : [], query);
    case '/api/indexes': return page([
      { id: '52', root: archiveRoot, files: 236, folders: 17, path_state: 'available', exists: true,
        can_remove: false, has_active_job: false, active_job_id: null, active_job_status: null, created_at: date, last_indexed_at: date },
      { id: '53', root: coast, files: 5, folders: 1, path_state: 'available', exists: true,
        can_remove: false, has_active_job: false, active_job_id: null, active_job_status: null, created_at: date, last_indexed_at: date },
    ], query);
    case '/api/quarantine':
    case '/api/schedules':
    case '/api/organizer-profiles':
    case '/api/work-jobs': return page([], query);
    default: return undefined;
  }
}
