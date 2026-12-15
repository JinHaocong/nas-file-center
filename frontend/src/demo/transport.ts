import coast from './images/coast.jpg';
import woods from './images/woods.jpg';
import { demoAlbumPreview, demoBrowse } from './browse';
import {
  batchResults, conflictFolder, entries, ids, library, mediaFolder, photoConflict, photoLibrary,
  previewMoves, previewUnits, progress, task, timestamp, workflow, workflowFiles, workflowFolder,
} from './fixtures';
import { cleanupMediaTasks, mediaDedupeRequest, mediaTasks, resetMediaDedupe } from './mediaDedupe';
import { resetDemo as resetSession, saveDemo, session } from './session';

export function resetDemo() {
  resetSession();
  resetMediaDedupe();
}

const organizer = '/api/media-organizer';
const previewPath = `${organizer}/previews/${ids.preview}`;
const batchPath = `${organizer}/batches/${ids.batch}`;
const workflowPath = `/api/workflows/${ids.workflow}`;
const digest = 'a'.repeat(64);
const unavailable = () => Response.json({ detail: '此操作未纳入演示。' }, { status: 405 });
const notFound = () => Response.json({ detail: '找不到此演示记录。' }, { status: 404 });
const reply = (body: unknown) => Response.json(body);
const organized = () => session.batchStart > 0 && Date.now() - session.batchStart >= 4400;
const indexed = () => session.indexStart > 0 && Date.now() - session.indexStart >= 9500;

/** Resolve counters and pagination from the app's ordinary query parameters. */
function paginate<T>(url: URL, items: T[]) {
  const page = Math.max(1, Math.floor(Number(url.searchParams.get('page'))) || 1);
  const page_size = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get('page_size'))) || 25));
  return { items: items.slice((page - 1) * page_size, page * page_size), total: items.length, page, page_size,
    has_more: items.length > page * page_size };
}

/** Limit a simulated preview to the selected fixture subtree. */
function inScope(path: string, scope: string) {
  return path === scope || path.startsWith(`${scope}/`);
}

/** Read the current records and simulated job progress from a single clock. */
function taskRows() {
  const complete = organized();
  const doneIndex = indexed();
  const rows = [
    ...mediaTasks(),
    task('410', 'index-root', 'completed', progress(236, 236, '文件索引已更新'), { root: '/data/项目资料' }),
    task('409', 'fclones-scan', 'completed', progress(162, 162, '扫描完成'), { root: '/data/相册备份' }),
  ];
  if (session.previewScope) rows.unshift(task(ids.preview, 'media-organizer-preview', 'completed',
    progress(3, 3, '目录预览完成'), { selection: session.previewScope }));
  if (session.batchStart) rows.unshift(task(ids.batch, 'media-organizer-batch', complete ? 'completed' : 'running',
    progress(complete ? 3 : 1, 3, complete ? '目录整理完成' : '正在整理海岸线随拍'),
    { selection: session.previewScope, preview_job_id: ids.preview }, new Date(session.batchStart).toISOString()));
  if (session.indexStart) rows.unshift(task(ids.index, 'index-root', doneIndex ? 'completed' : 'running',
    progress(doneIndex ? 126 : 72, 0, doneIndex ? '索引已完成' : '正在扫描文件'),
    { root: workflowFolder }, new Date(session.indexStart).toISOString()));
  if (session.workflowStart) {
    const started = new Date(session.workflowStart).toISOString();
    const message = '已刷新 3 个文件的时间戳';
    rows.unshift({ ...task(ids.run, 'workflow-quick-run', 'completed', progress(4, 4, message),
      { directory: workflowFolder, workflow_name: workflow.name }, started),
      checkpoint: { execution_job_id: ids.execution, phase: 'queued' } },
    task(ids.execution, 'batch-plan-execute', 'completed', progress(3, 3, message), { directory: workflowFolder }, started));
  }
  return rows;
}

/** Serve approved sample files from the demo bundle, never from the API URL. */
async function picture(url: URL, signal?: AbortSignal | null) {
  const path = url.searchParams.get('path') ?? '';
  if (path && (!inScope(path, library) || ['/data/项目资料', '/data/下载归档'].includes(path))) return notFound();
  if (!path && (url.searchParams.get('unit') !== conflictFolder || !session.batchStart)) return notFound();
  const alternate = path.endsWith('/001.jpg') || path.includes('相册备份') || path.includes('城市夜景') ||
    path.endsWith('IMG_8202.jpg') || url.searchParams.get('side') === 'target';
  const asset = await fetch(alternate ? woods : coast, { signal });
  if (!asset.ok) return notFound();
  return new Response(await asset.blob(), { headers: {
    'content-type': 'image/jpeg', 'x-image-width': '900', 'x-image-height': alternate ? '1350' : '583', 'x-image-format': 'JPEG',
  } });
}

/** Model the guided workflow, requiring a completed index and a matching confirmation. */
function workflowWrite(path: string, body: Record<string, unknown>) {
  const runtimeInputs = body.runtime_inputs as { directory?: unknown } | undefined;
  const directory = path === `${workflowPath}/preview` ? runtimeInputs?.directory : body.directory;
  if (directory !== workflowFolder || body.revision !== workflow.current_revision) {
    return Response.json({ detail: '请在「摄影素材 / 待归档」中体验本示例工作流。' }, { status: 422 });
  }
  if (path === `${workflowPath}/preview`) {
    if (!indexed()) return Response.json({ error: { code: 'WORKFLOW_DIRECTORY_NOT_INDEXED', message: '请先建立文件索引',
      details: { directory: workflowFolder, index_directory: workflowFolder } } }, { status: 422 });
    return reply({ workflow_id: ids.workflow, workflow_revision: 1, workflow_mode: 'file', compile_digest: digest,
      planned_operations_count: 3, preview_source: 'index', file_summary: { directory: workflowFolder, operation_counts: { touch: 3 } },
      items: workflowFiles.map(name => ({ source_path: `${workflowFolder}/${name}`, operation: 'touch' })), total_pages: 1 });
  }
  if (path === `${workflowPath}/quick-run/index` && body.index_directory === workflowFolder) {
    session.indexStart ||= Date.now();
    saveDemo();
    return reply({ job_id: ids.index, index_directory: workflowFolder });
  }
  if (path === `${workflowPath}/quick-run` && indexed() && body.expected_compile_digest === digest) {
    session.workflowStart = Date.now();
    saveDemo();
    return reply({ job_id: ids.run });
  }
  return unavailable();
}

/** Build the report rows against the same files used by the workspace. */
function preview(url: URL) {
  if (!session.previewScope) return notFound();
  const complete = organized();
  const all = previewUnits.filter(unit => inScope(unit.unit, session.previewScope)).map(unit =>
    complete && unit.status === 'ready' ? { ...unit, status: 'already_organized', needed_moves: 0, renamed_count: 0,
      mapping_id: null, sample_moves: [], total_proposals: 0 } : unit);
  const filter = url.searchParams.get('status_filter');
  const result = paginate(url, all.filter(unit => !filter || filter === 'all' || unit.status === filter));
  const sum = <K extends 'needed_moves' | 'renamed_count'>(key: K) => all.reduce((total, unit) => total + unit[key], 0);
  const totals = all.reduce((total, unit) => ({ P: total.P + unit.totals.P, V: total.V + unit.totals.V, Other: 0 }),
    { P: 0, V: 0, Other: 0 });
  return reply({ job_id: ids.preview, selection: session.previewScope, status: 'completed', error: null,
    progress: progress(all.length, all.length, '目录预览完成'), execution_enabled: true,
    units: result.items, page: result.page, page_size: result.page_size, filtered_total: result.total,
    summary: { unit_count: all.length, ready_count: all.filter(unit => unit.status === 'ready').length,
      blocked_count: all.filter(unit => unit.status === 'blocked').length,
      already_organized_count: all.filter(unit => unit.status === 'already_organized').length,
      needs_assignment_count: 0, skipped_count: 0, file_count: totals.P + totals.V, totals,
      needed_moves: sum('needed_moves'), renamed_count: sum('renamed_count'),
      total_bytes: all.reduce((total, unit) => total + (unit.total_bytes ?? 0), 0), wrapper_cleanup_count: 0 } });
}

/** List the simulated batch outcomes, including the preserved conflict. */
function batch(url: URL) {
  if (!session.batchStart) return notFound();
  const complete = organized();
  const all = (complete ? batchResults : batchResults.slice(0, 1)).filter(row => inScope(row.unit, session.previewScope));
  const filter = url.searchParams.get('status_filter');
  const result = paginate(url, all.filter(row => !filter || filter === 'all' || row.status === filter));
  return reply({ job_id: ids.batch, preview_job_id: ids.preview, selection: session.previewScope,
    status: complete ? 'completed' : 'running', error: null, progress: progress(all.length, 3, complete ? '目录整理完成' : '正在整理海岸线随拍'),
    page: result.page, page_size: result.page_size, filtered_total: result.total, items: result.items,
    summary: { success_count: 1, conflict_count: all.filter(row => row.status === 'conflict').length,
      skipped_count: all.filter(row => row.status === 'skipped').length, failed_count: 0 } });
}

/** Provide the two frozen sample paths for the actual conflict inspector. */
function conflict(unit: unknown) {
  if (!session.batchStart || unit !== conflictFolder) return notFound();
  return reply({ job_id: ids.batch, unit: conflictFolder, target_directory: conflictFolder, reason: '目标路径已存在',
    status: 'blocked', target_path: photoConflict.target, position: 1, total: 1, can_recheck: true, read_only: true, next_unit: null, previous_unit: null,
    source: { type: 'file', name: 'DSC_0198.jpg', path: photoConflict.source, bytes: 4_700_000 },
    target: { type: 'file', name: '001.jpg', path: photoConflict.target, bytes: 3_500_000 } });
}

/** Resolve reads in memory; only thumbnails load additional bundled assets. */
function read(url: URL, signal?: AbortSignal | null): Response | Promise<Response> {
  const path = url.pathname;
  if (path === '/api/auth/me') return reply({ id: '1', username: '演示访客', role: 'admin', is_admin: true });
  if (path === '/api/settings') return reply({ allowed_roots: [library], allow_mutation: true, allow_delete: false,
    safe_mode: false, protect_last_file: true, quarantine_root: '/demo-quarantine', verification_hash: 'sha256', fclones_binary: 'fclones' });
  if (path === '/api/media/thumbnail' || path === `${batchPath}/conflict/image`) return picture(url, signal);
  const selected = url.searchParams.get('path') || library;
  if (path === '/api/filesystem/list') {
    if (!inScope(selected, library)) return notFound();
    const search = url.searchParams.get('search')?.toLowerCase() ?? '';
    const onlyDirs = url.searchParams.get('directories_only') === 'true';
    const files = entries(selected, organized(), session.workflowStart);
    if (onlyDirs && selected === library) {
      for (const name of ['Download', 'Else']) {
        files.push({ name, path: library + '/' + name, type: 'directory', mtime_ns: Date.parse(timestamp) * 1e6 });
      }
    }
    const rows = files.filter(item =>
      (!onlyDirs || item.type === 'directory') && item.name.toLowerCase().includes(search));
    return reply({ ...paginate(url, rows), path: selected, parent: selected === library ? null : selected.slice(0, selected.lastIndexOf('/')),
      allowed_roots: [library] });
  }
  if (path === '/api/filesystem/resolve-directory') return reply({ matches: inScope(selected, library)
    ? [{ path: selected, root: library, alias: null }] : [] });
  if (path === '/api/filesystem/path-formats') return reply({ container_path: selected, nas_path: `演示存储${selected.slice(library.length)}` });
  if (path === '/api/filesystem/directory-overview') return reply({ overview: selected === workflowFolder
    ? { images: 3, videos: 0, files: 3, total_bytes: 11_850_000 }
    : selected === mediaFolder ? { images: 3, videos: 2, files: 5, total_bytes: 112_530_000 } : null });
  if (path === '/api/filesystem/directory-recent-task') return reply({ task: null });
  if (path === '/api/filesystem/favorites') return reply({ items: [{ id: '1', path: photoLibrary, label: '摄影素材', exists: true }] });
  if (path === '/api/filesystem/recent') return reply({ items: [{ path: workflowFolder, exists: true }, { path: mediaFolder, exists: true }] });
  if (path === '/api/tasks/worker') return reply({ status: 'online', worker_id: 'demo-worker', started_at: timestamp,
    heartbeat_at: new Date().toISOString(), heartbeat_age_seconds: 0 });
  if (path.startsWith('/api/tasks')) {
    const rows = taskRows();
    if (path === '/api/tasks/queue') return reply(paginate(url, rows.filter(row => row.status === 'running')));
    if (path === '/api/tasks') {
      const status = url.searchParams.get('status'), kind = url.searchParams.get('job_type');
      const search = url.searchParams.get('q')?.toLowerCase() ?? '';
      return reply(paginate(url, rows.filter(row => (!status || row.status === status) && (!kind || row.job_type === kind)
        && JSON.stringify(row).toLowerCase().includes(search))));
    }
    const id = /^\/api\/tasks\/(\d+)$/.exec(path)?.[1];
    if (id) { const record = rows.find(row => row.id === id); return record ? reply(record) : notFound(); }
    return reply(paginate(url, []));
  }
  if (path === '/api/workflows') return reply([workflow]);
  if (path === workflowPath) return reply(workflow);
  if (path === `${workflowPath}/revisions`) return reply([{ ...workflow, workflow_id: ids.workflow, change_summary: '创建演示工作流' }]);
  if (path === `${workflowPath}/latest-run`) return reply(taskRows().find(row => row.id === ids.run) ?? null);
  if (path === `/api/workflows/quick-runs/${ids.run}/result`) return reply(!session.workflowStart ? null : {
    plan_id: ids.plan, execution_job_id: ids.execution, outcome: 'completed', moved_count: 0, renamed_count: 0,
    other_completed_count: 3, skipped_count: 0, failed_count: 0, unprocessed_count: 0, failure_reason: null,
    result_directory: workflowFolder, failed_items: [], page: 1, page_size: 25,
  });
  if (path === previewPath) return preview(url);
  if (path === `${previewPath}/mappings/coast` && session.previewScope) {
    const paging = paginate(url, previewMoves);
    return reply({ page: paging.page, page_size: paging.page_size, moves: paging.items, total_moves: paging.total });
  }
  if (path === batchPath) return batch(url);
  if (path === `${batchPath}/conflict`) return conflict(url.searchParams.get('unit'));
  const example = demoBrowse(path, url.searchParams);
  return example === undefined ? notFound() : reply(example);
}

/** Keep mutations local and explicitly allow only demonstrable operations. */
function write(url: URL, init: RequestInit) {
  const path = url.pathname;
  const taskId = /^\/api\/tasks\/(\d+)$/.exec(path)?.[1];
  if (init.method === 'DELETE' && taskId) return cleanupMediaTasks(taskId, {
    clear_media_cache: url.searchParams.get('clear_media_cache') === 'true',
    clear_media_ignores: url.searchParams.get('clear_media_ignores') === 'true',
  }) ?? unavailable();
  if (init.method !== 'POST') return unavailable();
  const body: Record<string, unknown> = typeof init.body === 'string' ? JSON.parse(init.body) : {};
  if (path === '/api/tasks/clear-history') {
    const { statuses } = body;
    if (!Array.isArray(statuses) || !statuses.length || !statuses.every(value =>
      ['completed', 'failed', 'cancelled'].includes(value))) {
      return Response.json({ detail: '请先选择要清理的任务状态。' }, { status: 400 });
    }
    return cleanupMediaTasks(statuses, {
      clear_media_cache: body.clear_media_cache === true,
      clear_media_ignores: body.clear_media_ignores === true,
    }) ?? unavailable();
  }
  if (path === '/api/filesystem/recent') return read(url);
  if (path.startsWith(`${workflowPath}/`)) return workflowWrite(path, body);
  if (path === `${organizer}/previews` && typeof body.selection === 'string' && inScope(body.selection, library)) {
    if (session.batchStart && body.selection !== session.previewScope) return Response.json({ detail: '重置演示后可重新选择整理范围。' }, { status: 409 });
    session.previewScope = body.selection;
    saveDemo();
    return reply({ job_id: ids.preview, status: 'completed' });
  }
  if (path === `${previewPath}/batches` && inScope(mediaFolder, session.previewScope)) {
    session.batchStart ||= Date.now();
    saveDemo();
    return reply({ job_id: ids.batch, status: organized() ? 'completed' : 'running', preview_job_id: ids.preview });
  }
  if (path === `${batchPath}/conflict/recheck`) return conflict(body.unit);
  if (path === `${organizer}/albums/previews`) {
    const album = demoAlbumPreview(body.root);
    return album ? reply(album) : Response.json({ detail: '请选择「相册备份」体验相册整理。' }, { status: 422 });
  }
  return unavailable();
}

/** Route demo API calls locally, with no network fallback when data is missing. */
export async function demoRequest(input: string, init: RequestInit = {}) {
  init.signal?.throwIfAborted();
  if (!input.startsWith('/api/')) return unavailable();
  const url = new URL(input, 'https://demo.invalid');
  if (url.origin !== 'https://demo.invalid' || !url.pathname.startsWith('/api/')) return unavailable();
  if (/^\/api\/media-dedupe\/scans(?:\/|$)/.test(url.pathname)) return mediaDedupeRequest(url, init);
  return !init.method || init.method === 'GET' ? read(url, init.signal) : write(url, init);
}
