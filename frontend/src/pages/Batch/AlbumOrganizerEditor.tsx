import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { Inbox, TriangleAlert } from 'lucide-react';

import { albumOrganizerApi, type AlbumJob, type AlbumPreview } from '../../api/albumOrganizer';
import { getStructuredApiError } from '../../api/errors';
import { filesystemApi } from '../../api/filesystem';
import { DirectoryPicker } from '../../components/DirectoryPicker';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleConfirmDialog } from '../../components/ui/ConsoleConfirmDialog';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { useAuth } from '../../contexts/AuthContext';
import type { TaskStatus } from '../../types/task';
import { isSqliteId } from '../../utils/sqliteId';
import { AlbumOrganizerReport } from './AlbumOrganizerReport';

const previewKey = 'album_preview';
const batchKey = 'album_batch';

/** Load the current account's last successfully scanned album when storage is available. */
function rememberedAlbum(preferenceKey: string | null): string {
  if (!preferenceKey) return '';
  try { return window.localStorage.getItem(preferenceKey) ?? ''; }
  catch { return ''; }
}

/** Bind album tasks independently of ordinary organizer IDs. */
export function albumOrganizerJobId(params: URLSearchParams, key: typeof previewKey | typeof batchKey): string | null {
  const id = params.get(key);
  return id && isSqliteId(id) ? id : null;
}

/** Album mode is explicit. Ordinary organizer history keeps its existing route. */
export function AlbumOrganizerMode({ album, onChange, disabled }: {
  album: boolean; onChange: (album: boolean) => void; disabled?: boolean;
}) {
  return <div className="nfc-album-mode">
    <span className="nfc-album-control-label">整理方式</span>
    <div role="group" className="nfc-album-segment" aria-label="整理方式">
      <button type="button" aria-pressed={!album} disabled={disabled} onClick={() => onChange(false)}>
        <ConsoleIcon name="layers" size={15} />普通整理
      </button>
      <button type="button" aria-pressed={album} disabled={disabled} onClick={() => onChange(true)}>
        <ConsoleIcon name="image" size={15} />相册整理
      </button>
    </div>
    {album && <span className="nfc-album-mode-note">按拍摄年月归档 · 保留实况配对</span>}
  </div>;
}

interface Selection {
  previewId: string;
  months: Set<string>;
}

interface Confirmation {
  preview: AlbumPreview;
  months: string[];
  files: number;
  held: number;
}

/** Keep polling queued, running and cancel-requested jobs, including resumed jobs. */
function active(status?: TaskStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'cancel_requested' || status === 'paused';
}

/** Contextual progress and recovery actions for worker-owned scans and batches. */
function AlbumJobNotice({ job, batch, routeState }: { job: AlbumJob; batch: boolean; routeState: unknown }) {
  const running = active(job.status);
  return <section className="nfc-album-job" aria-label={batch ? '相册归档任务' : '相册扫描任务'}
    aria-live="polite">
    <div>
      <strong>{batch ? '相册归档' : '相册扫描'}</strong>
      <StatusBadge status={job.status} label={batch && job.status === 'completed' ? '归档完成' : undefined} />
      {job.progress.total > 0 && <span>{job.progress.current} / {job.progress.total}</span>}
      {job.progress.message && <span>{job.progress.message}</span>}
    </div>
    {job.error && <p role="alert">{job.error}</p>}
    {running && job.progress.total > 0 && <progress value={job.progress.current}
      max={job.progress.total} aria-label="任务进度" />}
    <Link className="nfc-console-button nfc-console-button-secondary nfc-console-button-sm"
      to={'/tasks?' + new URLSearchParams({ task: job.job_id })} state={routeState}>
      <ConsoleIcon name="activity" size={14} />查看任务
    </Link>
  </section>;
}

/** Select the album root, review one frozen preview, then enqueue only the checked months. */
export function AlbumOrganizerEditor({ workspaceHeader, onChangeMode }: {
  workspaceHeader: ReactNode; onChangeMode: (album: boolean) => void;
}) {
  const [params, setParams] = useSearchParams();
  const { state: routeState } = useLocation();
  const { user, loading } = useAuth();
  const canPreview = user?.role === 'admin';
  const preferenceKey = user && canPreview ? 'nfc-album-root:' + user.id : null;
  const previewId = albumOrganizerJobId(params, previewKey);
  const explicitBatch = albumOrganizerJobId(params, batchKey);
  const [rootChoice, setRootChoice] = useState<string>();
  const [checked, setChecked] = useState<Selection>();
  const [confirmed, setConfirmed] = useState<Confirmation | null>(null);
  const [staleId, setStaleId] = useState<string>();
  const [problem, setProblem] = useState('');
  const lock = useRef(false);
  const mounted = useRef(true);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const scanButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const previewQuery = useQuery({
    queryKey: ['albumOrganizerPreview', previewId],
    queryFn: () => albumOrganizerApi.getPreview(previewId!),
    enabled: Boolean(previewId && canPreview),
    refetchInterval: query => active(query.state.data?.status) ? 1200 : false,
  });
  const preview = canPreview ? previewQuery.data : undefined;
  const linkedBatch = preview?.batch_job_id;
  const batchId = explicitBatch ?? (linkedBatch && isSqliteId(linkedBatch) ? linkedBatch : null);
  const batchQuery = useQuery({
    queryKey: ['albumOrganizerBatch', batchId],
    queryFn: () => albumOrganizerApi.getBatch(batchId!),
    enabled: Boolean(batchId && canPreview),
    refetchInterval: query => active(query.state.data?.status) ? 1200 : false,
  });
  const batch = canPreview ? batchQuery.data : undefined;
  const root = batch?.root ?? preview?.root ?? rootChoice ?? params.get('directory') ?? rememberedAlbum(preferenceKey);
  const inbox = preview?.root === root ? preview.inbox
    : batch?.root === root ? batch.inbox : root.replace(/\/+$/, '') + '/最近项目';
  const formats = useQuery({
    queryKey: ['filesystem', 'path-formats', user?.id, root],
    queryFn: () => filesystemApi.pathFormats(root),
    enabled: Boolean(canPreview && root),
    retry: false,
    staleTime: 30000,
  });
  const displayRoot = formats.data?.container_path === root ? formats.data.nas_path || root : root;
  const displayInbox = inbox.startsWith(root + '/') ? displayRoot + inbox.slice(root.length) : inbox;
  const currentPreview = preview?.root === root && preview.status === 'completed' ? preview : undefined;
  const selectable = currentPreview?.months.filter(month => month.file_count > 0).map(month => month.month) ?? [];
  const selected = checked && checked.previewId === currentPreview?.job_id
    ? checked.months : new Set(selectable);
  const start = useMutation({ mutationFn: albumOrganizerApi.startPreview });
  const execute = useMutation({
    mutationFn: (scope: Confirmation) => albumOrganizerApi.execute(scope.preview.job_id, scope.months),
  });
  const pendingScan = Boolean(previewId && previewQuery.isPending && canPreview);
  const pendingBatch = Boolean(batchId && batchQuery.isPending && canPreview);
  const busy = start.isPending || execute.isPending || active(preview?.status) || active(batch?.status) || pendingBatch;
  const canExecute = Boolean(canPreview && currentPreview?.execution_enabled
    && currentPreview.job_id !== staleId && !batchId && !busy && !previewQuery.isError);
  const invalidId = (params.has(previewKey) && !previewId) || (params.has(batchKey) && !explicitBatch);

  useEffect(() => {
    if (!preferenceKey || !currentPreview || previewQuery.isError) return;
    try { window.localStorage.setItem(preferenceKey, currentPreview.root); }
    catch { /* The current route still works when browser storage is unavailable. */ }
  }, [preferenceKey, currentPreview, previewQuery.isError]);

  /** Replace album-only query parameters and retain the existing route state. */
  function setJobIds(nextPreview?: string, nextBatch?: string) {
    setParams(current => {
      const next = new URLSearchParams(current);
      if (nextPreview) next.set(previewKey, nextPreview);
      else next.delete(previewKey);
      if (nextBatch) next.set(batchKey, nextBatch);
      else next.delete(batchKey);
      return next;
    }, { replace: true, state: routeState });
  }

  /** Changing root immediately invalidates selection and the old checked preview. */
  function chooseRoot(value: string | string[]) {
    if (lock.current || busy) return;
    const next = Array.isArray(value) ? value[0] ?? '' : value;
    if (next === root) return;
    setRootChoice(next);
    setChecked(undefined);
    setProblem('');
    setStaleId(undefined);
    setJobIds();
  }

  /** Request a fresh read-only scan for the explicit album root. */
  async function scan() {
    if (lock.current || !root || !canPreview || busy || pendingScan) return;
    lock.current = true;
    setProblem('');
    setRootChoice(root);
    try {
      const next = await start.mutateAsync(root);
      if (!mounted.current) return;
      if (!isSqliteId(next.job_id)) throw new Error('返回的预览任务编号无效');
      setChecked(undefined);
      setStaleId(undefined);
      setJobIds(next.job_id);
    } catch (error) {
      if (mounted.current) setProblem(getStructuredApiError(error).message || '无法开始相册扫描');
    } finally {
      lock.current = false;
    }
  }

  /** Snapshot exactly the months shown in the confirmation, independent of later refreshes. */
  function review() {
    if (!currentPreview || !canExecute || !selected.size) return;
    const months = currentPreview.months.filter(month => selected.has(month.month) && month.file_count > 0);
    if (!months.length) return;
    setProblem('');
    setConfirmed({
      preview: currentPreview,
      months: months.map(month => month.month),
      files: months.reduce((sum, month) => sum + month.file_count, 0),
      held: months.reduce((sum, month) => sum + month.review_count, 0),
    });
  }

  /** Submit the reviewed scope once and hold stale previews until another scan. */
  async function submit() {
    if (lock.current || !confirmed || !canExecute || confirmed.preview.job_id !== currentPreview?.job_id) return;
    lock.current = true;
    setProblem('');
    try {
      const next = await execute.mutateAsync(confirmed);
      if (!mounted.current) return;
      if (!isSqliteId(next.job_id)) throw new Error('返回的归档任务编号无效');
      setJobIds(confirmed.preview.job_id, next.job_id);
      setConfirmed(null);
    } catch (error) {
      if (!mounted.current) return;
      const result = getStructuredApiError(error);
      if (result.status === 409 || result.status === 404) {
        setStaleId(confirmed.preview.job_id);
        setConfirmed(null);
        void previewQuery.refetch();
        setProblem(result.message.includes('重新扫描') ? result.message
          : (result.message || '预览已失效') + '。请重新扫描后再确认。');
      } else {
        setProblem(result.message || '未能提交归档任务');
      }
    } finally {
      lock.current = false;
    }
  }

  /** Update checkboxes without using their row's inspection or sorting state. */
  function toggleMonth(month: string) {
    if (!currentPreview || busy || !selectable.includes(month)) return;
    const months = new Set(selected);
    if (months.has(month)) months.delete(month);
    else months.add(month);
    setChecked({ previewId: currentPreview.job_id, months });
  }

  /** Select exactly the actionable months in the current preview. */
  function toggleAll() {
    if (!currentPreview || busy) return;
    const all = selectable.every(month => selected.has(month));
    setChecked({ previewId: currentPreview.job_id, months: new Set(all ? [] : selectable) });
  }

  return <>
    {workspaceHeader}
    <div className="nfc-album-workspace">
      <section className="nfc-album-scope" aria-label="相册整理设置">
        <AlbumOrganizerMode album onChange={onChangeMode} disabled={start.isPending || execute.isPending} />
        <div className="nfc-album-path-row">
          <span className="nfc-album-control-label" id="album-root-label">相册根目录</span>
          <div className="nfc-album-input" role="group" aria-labelledby="album-root-label">
            <ConsoleIcon name="folder" size={16} />
            <DirectoryPicker value={root} displayPath={displayRoot} onChange={chooseRoot} disabled={!canPreview || busy || pendingScan}
              allowManualInput={false} placeholder="选择相册根目录" />
          </div>
          <ConsoleButton className="nfc-album-button nfc-album-scan" ref={scanButton} size="sm"
            leadingIcon={<ConsoleIcon name="refresh" size={15} />} disabled={!root || !canPreview || busy || pendingScan}
            loading={start.isPending} onClick={() => void scan()}>{previewId ? '重新扫描' : '扫描预览'}</ConsoleButton>
        </div>
        <div className="nfc-album-inbox">
          <span className="nfc-album-inbox-label"><Inbox size={16} aria-hidden="true" />备份入口</span>
          <code title={root ? inbox : undefined}>{root ? displayInbox : '最近项目'}</code><ConsoleIcon name="arrow-right" size={15} />
          <code>{root ? displayRoot.replace(/\/+$/, '') + '/YYYY-MM' : '相册根目录/YYYY-MM'}</code>
          <span className="nfc-album-inbox-note">归档后保留「最近项目」，供下次备份</span>
        </div>
      </section>
      {(!canPreview && !loading) && <p className="nfc-album-inline-state" role="status">相册整理需要管理员权限。</p>}
      {invalidId && <p className="nfc-v2-batch-error" role="alert">相册任务编号无效。</p>}
      {problem && !confirmed && <p className="nfc-v2-batch-error" role="alert">{problem}</p>}
      {(pendingScan || pendingBatch) && <p className="nfc-album-inline-state" role="status">正在读取相册任务…</p>}
      {previewQuery.isError && <div className="nfc-album-inline-state" role="alert">
        <p>{getStructuredApiError(previewQuery.error).message || '无法读取相册预览'}</p>
        <ConsoleButton size="sm" onClick={() => void previewQuery.refetch()}>重新读取预览</ConsoleButton>
      </div>}
      {batchQuery.isError && <div className="nfc-album-inline-state" role="alert">
        <p>{getStructuredApiError(batchQuery.error).message || '无法读取归档任务'}</p>
        <ConsoleButton size="sm" onClick={() => void batchQuery.refetch()}>重新读取任务</ConsoleButton>
      </div>}
      {preview && preview.status !== 'completed' && <AlbumJobNotice job={preview} batch={false} routeState={routeState} />}
      {batch && <AlbumJobNotice job={batch} batch routeState={routeState} />}
      {currentPreview && <AlbumOrganizerReport key={currentPreview.job_id}
        preview={currentPreview} displayRoot={displayRoot} selected={selected} onToggleMonth={toggleMonth} onToggleAll={toggleAll}
        selectionDisabled={busy || !!batchId}
        action={<div className="nfc-album-footer-actions">
          {!currentPreview.execution_enabled && <span>当前仅可预览</span>}
          <ConsoleButton ref={confirmButton} className="nfc-album-button" variant="primary" size="sm"
            leadingIcon={<ConsoleIcon name="arrow-right" size={15} />}
            disabled={!canExecute || !selected.size} onClick={review}>整理所选月份</ConsoleButton>
        </div>} />}
    </div>
    <ConsoleConfirmDialog open={confirmed !== null} onOpenChange={open => { if (!open) setConfirmed(null); }}
      className="nfc-album-confirm" title="确认整理所选月份" danger={false}
      icon={<ConsoleIcon name="layers" size={20} />} confirmIcon={<ConsoleIcon name="arrow-right" size={15} />}
      confirmText="确认整理" onConfirm={() => void submit()} busy={execute.isPending} disabled={!canExecute}
      launcher={confirmButton} returnFocusFallback={() => scanButton.current}
      description={confirmed && <div className="nfc-album-confirm-copy">
        <dl><div><dt>选中月份</dt><dd>{confirmed.months.length} 个月</dd></div>
          <div><dt>待移动</dt><dd>{confirmed.files} 个文件</dd></div></dl>
        <div className="nfc-album-confirm-path">
          <strong>来源</strong><code title={confirmed.preview.inbox}>{displayInbox}</code>
          <strong>目标月份</strong><span>{confirmed.months.join('、')}</span>
        </div>
        {confirmed.held > 0 && <div className="nfc-album-confirm-note">
          <TriangleAlert size={16} aria-hidden="true" />{confirmed.held} 个待核对文件保留在原位置。
        </div>}
        <p>实况照片与视频成对归档。「最近项目」目录会留给下次备份。</p>
        {problem && <p className="nfc-v2-batch-error" role="alert">{problem}</p>}
      </div>} />
  </>;
}
