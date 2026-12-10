import type { MediaBatchPreviewUnit } from '../api/mediaOrganizerBatch';
import type { DirectoryItem } from '../types';
import type { TaskDetail, TaskProgress } from '../types/task';

export const library = '/data';
export const photoLibrary = `${library}/摄影素材`;
export const mediaFolder = `${photoLibrary}/海岸线随拍`;
export const conflictFolder = `${photoLibrary}/海岸线选片`;
const archivedFolder = `${photoLibrary}/城市夜景`;
export const workflowFolder = `${photoLibrary}/待归档`;
export const timestamp = '2026-12-10T06:20:00Z';
export const ids = {
  workflow: '421', preview: '422', batch: '423', index: '424', run: '425', execution: '426', plan: '427',
};
export const workflowFiles = ['IMG_8201.jpg', 'IMG_8202.jpg', 'IMG_8203.jpg'];
const original = ['DSC_0168.jpg', 'DSC_0172.jpg', 'DSC_0193.jpg', '海边步道.mp4', '日落延时.mp4'];
const sizes = [3_820_000, 4_930_000, 3_100_000, 51_000_000, 49_680_000];
const photoBucket = 'P [3 11.3MiB]';
const videoBucket = 'V [2 96.0MiB]';
const directories: Record<string, string[]> = {
  [library]: ['摄影素材', '相册备份', '项目资料', '下载归档', '家庭影片'],
  [`${library}/项目资料`]: ['拍摄备份'],
  [photoLibrary]: ['海岸线随拍', '海岸线选片', '城市夜景', '待归档'],
  [`${library}/相册备份`]: ['最近项目', '2026-12'],
};
const files: Record<string, string[]> = {
  [photoLibrary]: ['拍摄清单.pdf', '归档说明.txt'],
  [mediaFolder]: original,
  [conflictFolder]: ['001.jpg', 'DSC_0198.jpg'],
  [archivedFolder]: ['001.jpg', '002.jpg', '003.jpg', '004.jpg'],
  [workflowFolder]: workflowFiles,
  [`${library}/相册备份/最近项目`]: ['IMG_8202.HEIC', 'IMG_8203.HEIC', 'IMG_8204.HEIC', 'IMG_8204.MOV', 'IMG_8206.HEIC'],
  [`${library}/相册备份/2026-12`]: ['DSC_0172.jpg'],
  [`${library}/项目资料/拍摄备份`]: ['DSC_0172.jpg'],
  [`${library}/项目资料`]: ['拍摄清单.pdf', '交付说明.txt'],
  [`${library}/下载归档`]: ['素材备份.zip'],
  [`${library}/家庭影片`]: ['海边散步.mp4'],
};

/** Return a directory listing from the shared demonstration library. */
export function entries(path: string, organized: boolean, touchedAt: number) {
  const buckets = organized && path === mediaFolder ? [photoBucket, videoBucket] : directories[path] ?? [];
  const filenames = organized && path === mediaFolder ? []
    : organized && path === `${mediaFolder}/${photoBucket}` ? ['001.jpg', '002.jpg', '003.jpg']
    : organized && path === `${mediaFolder}/${videoBucket}` ? ['001.mp4', '002.mp4'] : files[path] ?? [];
  const mtime_ns = (path === workflowFolder && touchedAt || Date.parse(timestamp)) * 1e6;
  return [
    ...buckets.map((name): DirectoryItem => ({ name, path: `${path}/${name}`, type: 'directory', mtime_ns })),
    ...filenames.map((name, index): DirectoryItem => ({
      name, path: `${path}/${name}`, type: 'file', mtime_ns,
      size: sizes[index],
    })),
  ];
}

export const previewMoves = original.map((name, index) => {
  const photo = index < 3;
  const number = (photo ? index + 1 : index - 2).toString().padStart(3, '0');
  const target_name = `${number}${photo ? '.jpg' : '.mp4'}`;
  return {
    source: `${mediaFolder}/${name}`,
    target: `${mediaFolder}/${photo ? photoBucket : videoBucket}/${target_name}`,
    target_name, kind: photo ? 'P' as const : 'V' as const, bytes: sizes[index],
  };
});
const common = { organizer_mode: 'semantic' as const, truncated: false, read_only: true, wrapper_cleanup_count: 0 };
const ready: MediaBatchPreviewUnit = {
  ...common, unit: mediaFolder, status: 'ready', reason: null, operation: 'sort_mixed_media',
  groups: [
    { name: photoBucket, kind: 'P', count: 3, bytes: 11_850_000, destination: `${mediaFolder}/${photoBucket}` },
    { name: videoBucket, kind: 'V', count: 2, bytes: 100_680_000, destination: `${mediaFolder}/${videoBucket}` },
  ],
  totals: { P: 3, V: 2, Other: 0 }, total_bytes: 112_530_000, needed_moves: 5, renamed_count: 5,
  mapping_id: 'coast', sample_moves: previewMoves, total_proposals: 5, conflicts: [],
};
export const photoConflict = {
  reason: 'target_path_exists', source: `${conflictFolder}/DSC_0198.jpg`, target: `${conflictFolder}/001.jpg`,
};
const blocked: MediaBatchPreviewUnit = {
  ...common, unit: conflictFolder, status: 'blocked', reason: '目标路径已存在', operation: 'flatten_pure_media',
  groups: [], totals: { P: 2, V: 0, Other: 0 }, total_bytes: 8_200_000, needed_moves: 0, renamed_count: 0,
  mapping_id: null, sample_moves: [], total_proposals: 0, conflicts: [photoConflict],
};
const archived: MediaBatchPreviewUnit = {
  ...blocked, unit: archivedFolder, status: 'already_organized', reason: null,
  totals: { P: 4, V: 0, Other: 0 }, total_bytes: 16_270_000, conflicts: [],
};
export const previewUnits = [ready, blocked, archived];
export const batchResults = [
  { unit: mediaFolder, status: 'success', operation: 'sort_mixed_media', reason: '已完成整理' },
  { unit: conflictFolder, status: 'conflict', reason: '目标路径已存在', source_path: photoConflict.source, target_path: photoConflict.target },
  { unit: archivedFolder, status: 'skipped', reason: '已符合整理规则' },
];
export const workflow = {
  id: ids.workflow, name: '刷新照片时间戳', description: '为待归档照片统一更新时间戳。', mode: 'file',
  definition: {
    schema_version: 1, mode: 'file', steps: [
      { id: 'scan', type: 'scan', root_ids: [] },
      { id: 'touch', type: 'touch', touch_now: true, mtime_ns: null },
    ],
  },
  current_revision: 1, revision: 1, is_builtin: false, created_by_user_id: '1', archived_at: null,
  created_at: timestamp, updated_at: timestamp,
};
export type DemoTask = Omit<TaskDetail, 'id'> & { id: string };

/** Calculate the same progress shape used by the worker and task center. */
export function progress(current: number, total: number, message: string): TaskProgress {
  return { current, total, message, percent: total ? Math.round(current / total * 100) : null };
}

/** Compose a task record shared by the task ledger, the worker queue and the receipts. */
export function task(id: string, job_type: string, status: DemoTask['status'], stats: TaskProgress,
                     payload: Record<string, unknown>, started: string = timestamp): DemoTask {
  return {
    id, job_type, status, progress: stats, payload, checkpoint: {}, created_at: started, started_at: started,
    finished_at: status === 'completed' ? started : null, heartbeat_at: started, retry_of: null, error: null, error_code: null,
    capabilities: { supports_pause: false, supports_resume: false, supports_cancel: false, supports_retry: false },
  };
}
