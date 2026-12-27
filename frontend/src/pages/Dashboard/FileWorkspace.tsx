import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, CornerUpLeft, Ellipsis, FolderLock, LayoutGrid, List, Maximize2, Search, SlidersHorizontal, Star, TriangleAlert, X } from 'lucide-react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { PaperScene } from '../../components/paper/PaperScene';
import { useExpandSearch, useFileSearchReturn } from '../../components/layout/searchReturn';
import { usePaper } from '../../contexts/PaperContext';
import { PathBreadcrumb } from '../../components/DirectoryPicker';
import { buildDirectoryBreadcrumb } from '../../components/DirectoryPicker/path_model';
import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsoleOverflowActions } from '../../components/ui/ConsoleOverflowActions';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { ConsoleSheet } from '../../components/ui/ConsoleSheet';
import { MediaThumbnail, mediaThumbnailKind, ThumbnailSwitch } from '../../components/ui/MediaThumbnail';
import { StoragePreview } from '../../components/ui/StoragePreview';
import { WorkflowQuickRunSheet } from '../../components/workflows/WorkflowQuickRunSheet';
import { FolderReel } from './FolderReel';
import { favoriteTrail } from './workspaceFeedback';
import { DirectoryRecentTaskCard, directoryRecentTaskKey } from './DirectoryRecentTask';
import { WorkspaceBreadcrumbSegment } from './WorkspaceBreadcrumbSegment';
import { WorkspaceCopyPath } from './WorkspaceCopyPath';
import { useWorkspaceFileSelection, WorkspaceSelectionActions, WorkspaceSelectionList } from './WorkspaceFileSelection';
import { canQuickLook, WorkspaceEntries, WorkspaceEntriesLoading, workspaceEntryModified, workspaceEntryTypes } from './WorkspaceEntries';
import { DirectoryChildren, WorkspaceSummary } from './WorkspaceSummary';
import { WorkspaceEntryMenu, type WorkspaceMenuTarget } from './WorkspaceEntryMenu';
import { WorkspaceQuickLook } from './WorkspaceQuickLook';

import { getStructuredApiError } from '../../api/errors';
import { directoryHistoryKey, filesystemApi, type DirectoryOverview } from '../../api/filesystem';
import { useAuth } from '../../contexts/AuthContext';
import { useDisplayPreferences } from '../../contexts/DisplayPreferencesContext';

import { useResponsive } from '../../hooks/useResponsive';
import { useTitle } from '../../hooks/useTitle';
import { useWorkspaceMotionEnabled } from '../../hooks/useWorkspaceMotion';
import { formatBytes } from '../../utils/format';
import { useFileWorkspacePosition } from './useFileWorkspacePosition';
import { usePickFlight } from './usePickFlight';
import { useFileTransitions } from './useFileTransitions';

import type { DirectoryItem, User } from '../../types';

const pageSizes = [25, 50, 100];
const recentLimit = 8;
const directoryReadTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Keep the literal path, including spaces, and leave access checks to the server. */
function directoryParameter(params: URLSearchParams) {
  const [value, ...extras] = params.getAll('directory');
  return value?.startsWith('/') && !extras.length && !value.includes('\0') &&
    !value.split('/').some(part => part === '.' || part === '..') ? value : undefined;
}

/** Stable names and labels derive from the actual filesystem records. */
function pathName(path: string) {
  return path.split('/').filter(Boolean).at(-1) ?? path;
}

/** The directory shortcut carries the current path without starting an operation. */
function organizerLink(path: string) {
  return '/batch?' + new URLSearchParams({ operation: 'media-organize', directory: path });
}

function WorkspaceSearch({ initialValue, onSearch }: { initialValue: string; onSearch: (value: string) => void }) {
  const [draft, setDraft] = useState(initialValue);
  useEffect(() => setDraft(initialValue), [initialValue]);
  /** Submit explicitly so typing in a large directory does not trigger repeated scans. */
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    onSearch(draft.trim());
  }
  return <form className="nfc-file-workspace-search" role="search" onSubmit={submit}>
    <ConsoleIcon name="search" size={16} />
    <input type="search" aria-label="搜索当前目录" placeholder="搜索当前目录" value={draft}
      onChange={event => setDraft(event.target.value)} />
    {draft && <button type="button" aria-label="清除搜索" onClick={() => { setDraft(''); if (initialValue) onSearch(''); }}>
      <ConsoleIcon name="x" size={15} />
    </button>}
    {!draft && <kbd aria-hidden="true">/</kbd>}
    <button type="submit" className="nfc-file-workspace-search-submit" disabled={draft.trim() === initialValue}>搜索</button>
  </form>;
}

/** Enlarge the cover already decoded by MediaThumbnail without starting another NAS request. */
function FolderCover({ path }: { path: string }) {
  const name = pathName(path);
  const [cover, setCover] = useState<{ src: string; fromReel: boolean }>();
  return <Dialog.Root open={!!cover} onOpenChange={open => { if (!open) setCover(undefined); }}>
    <FolderReel path={path} large held={cover?.fromReel} />
    <Dialog.Trigger asChild>
      <button type="button" className="paper-expand" aria-label="放大目录封面" onClick={event => {
        const region = event.currentTarget.parentElement;
        const live = region?.querySelector<HTMLImageElement>('.paper-frame[data-live] img');
        const image = live ?? region?.querySelector<HTMLImageElement>(':scope > .nfc-media-thumbnail img');
        if (image?.currentSrc) setCover({ src: image.currentSrc, fromReel: !!live });
      }}><Maximize2 size={16} /></button>
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-quicklook-overlay" />
      <Dialog.Content className="paper-cover-dialog" aria-describedby={undefined}>
        <header><Dialog.Title>{name}</Dialog.Title>
          <Dialog.Close type="button" aria-label="关闭目录封面"><ConsoleIcon name="x" size={19} /></Dialog.Close>
        </header>
        {cover && <img src={cover.src} alt={name + '目录封面'} />}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

interface WorkspaceInspectionProps {
  account: User['id'] | null;
  current: string;
  entry?: DirectoryItem;
  onClose?: () => void;
  titleActions?: React.ReactNode;
  actions?: React.ReactNode;
  actionError?: string;
  storageRoot?: boolean;
  overview?: DirectoryOverview | null;
  recentTask?: React.ReactNode;
  pointerArea?: RefObject<HTMLElement>;
  mobile?: boolean;
  openCover?: () => void;
}

/** Make the media mix readable even when the selection contains no photos or videos. */
function overviewContents(overview: DirectoryOverview, desktop = false) {
  const media = [overview.images ? `${overview.images.toLocaleString()} ${desktop ? '张图片' : '张图'}` : '',
    overview.videos ? `${overview.videos.toLocaleString()} ${desktop ? '个视频' : '段视频'}` : ''].filter(Boolean);
  return media.join(' · ') || `${overview.files.toLocaleString()} 个文件`;
}

/** Label recognized image formats from their filename on either inspector layout. */
function inspectionType(entry: DirectoryItem | undefined) {
  const kind = entry?.type ?? 'directory';
  if (!entry || kind !== 'file' || mediaThumbnailKind(entry.path) !== 'image') {
    return workspaceEntryTypes[kind];
  }
  const extension = entry.path.slice(entry.path.lastIndexOf('.') + 1).toUpperCase();
  const format = extension === 'JPG' || extension === 'JFIF' ? 'JPEG' : extension === 'TIF' ? 'TIFF' : extension;
  return `${format} 图像`;
}

/** Keep a readable identity, cover and verified facts in both inspector layouts. */
function WorkspaceInspection({ current, entry, account, onClose, titleActions, actions, actionError,
  storageRoot, overview, recentTask, pointerArea, mobile = false, openCover }: WorkspaceInspectionProps) {
  const detailArea = useRef<HTMLDivElement>(null);
  const path = entry?.path ?? current;
  const directory = !entry || entry.type === 'directory';
  const coverKind = entry?.type === 'file' ? mediaThumbnailKind(path) : undefined;
  const modified = workspaceEntryModified(entry?.mtime_ns);
  const cover = !storageRoot && entry?.type !== 'symlink' && <div className="nfc-file-workspace-detail-cover">
    <MediaThumbnail path={path} kind={directory ? 'directory' : 'file'} size="cover"
      {...(coverKind && { inspectorCover: true })} />
    {openCover && <button type="button" className="paper-expand" aria-label="放大预览" onClick={openCover}><Maximize2 size={16} /></button>}
    {directory && <FolderCover key={path} path={path} />}
  </div>;
  return <div ref={detailArea} className="nfc-file-workspace-detail">
    {onClose && <header className="nfc-file-workspace-inspector-bar">
      <span>{directory ? '目录详情' : '文件详情'}</span>
      <div className="nfc-file-workspace-inspector-tools">
        {titleActions}
        <button type="button" className="nfc-file-workspace-icon" aria-label="关闭目录详情" title="收起详情" onClick={onClose}>
          <ConsoleIcon name="x" size={17} />
        </button>
      </div>
    </header>}
    <div key={coverKind ? 'media' : path} className="nfc-file-workspace-detail-body" data-previewing-media={coverKind || undefined}>
      {cover}
      <div className="nfc-file-workspace-detail-identity">
        <span className="nfc-file-workspace-detail-icon"><ConsoleIcon name={directory ? 'folder' : coverKind === 'image' ? 'image' : 'file-text'} size={20} /></span>
        <div><h2>{entry?.name ?? pathName(current)}</h2><span>{inspectionType(entry)}</span></div>
      </div>
      {storageRoot && <StoragePreview label={pathName(current)} pointerArea={pointerArea ?? detailArea} />}
      {(onClose || mobile) && overview && <dl className="nfc-file-workspace-detail-metrics" aria-label="目录统计"
        title="统计此目录及其子目录，排除符号链接、系统目录和其他挂载点">
        <div><dt>图片</dt><dd>{overview.images.toLocaleString()} 张</dd></div>
        <div><dt>视频</dt><dd>{overview.videos.toLocaleString()} 个</dd></div>
        <div><dt>占用</dt><dd>{formatBytes(overview.total_bytes)}</dd></div>
      </dl>}
      {actionError && <p className="nfc-file-workspace-copy-error" role="alert">{actionError}</p>}
      <dl className="nfc-file-workspace-detail-metadata">
        {!onClose && !mobile && overview && <>
          <div className="nfc-file-workspace-detail-fact" title="统计此目录及其子目录，排除符号链接、系统目录和其他挂载点">
            <dt>包含</dt><dd>{overviewContents(overview)}</dd>
          </div>
          <div className="nfc-file-workspace-detail-fact" title="统计范围内所有常规文件的大小">
            <dt>总大小</dt><dd>{formatBytes(overview.total_bytes)}</dd>
          </div>
        </>}
        {!directory && entry?.size != null && <div className="nfc-file-workspace-detail-fact">
          <dt>{coverKind ? '文件大小' : '大小'}</dt><dd>{formatBytes(entry.size)}</dd>
        </div>}
        {modified && <div className="nfc-file-workspace-detail-fact"><dt>修改时间</dt><dd>
          <time dateTime={modified.iso} title={modified.label}>{onClose ? modified.label.slice(0, 16) : modified.label}</time>
        </dd></div>}
        <div><dt>所在路径</dt><dd><CodePath value={path} copy={false} /></dd></div>
      </dl>
      <WorkspaceCopyPath key={JSON.stringify(['path-copy', account, path])} path={path} account={account} />
      {recentTask}
      {mobile && directory && !storageRoot && <DirectoryChildren account={account} path={path} />}
    </div>
    <div className="paper-desk-place" />
    {actions && <footer className="nfc-file-workspace-detail-actions">{actions}</footer>}
  </div>;
}

/** Render nearby entries behind the dimmer without moving or duplicating the interactive list. */
function FileDetailBackdrop({ directory, entries, selection, workspace }: {
  directory: string; entries: DirectoryItem[]; selection: DirectoryItem; workspace: RefObject<HTMLElement>;
}) {
  const [top, setTop] = useState(0);
  useLayoutEffect(() => {
    const pane = workspace.current?.closest('main');
    if (!pane) return;
    // Leave only the visible part of the real app header above the backdrop.
    const measure = () => setTop(Math.max(0, pane.getBoundingClientRect().top));
    measure();
    window.addEventListener('resize', measure, { passive: true });
    return () => window.removeEventListener('resize', measure);
  }, [workspace]);

  // WorkspaceEntries groups directories first, then keeps the supplied order.
  const ordered = [...entries.filter(item => item.type === 'directory'), ...entries.filter(item => item.type !== 'directory')];
  const index = ordered.indexOf(selection);
  const first = Math.max(0, index - 2);
  const folder = pathName(directory);
  const ancestors = directory.split('/').filter(Boolean).slice(-4, -1).join(' / ');

  return <div className="nfc-file-detail-backdrop" style={{ insetBlockStart: top }}>
    <div className="nfc-file-detail-backdrop-content">
      <strong>{folder}</strong>
      <div className="nfc-file-detail-backdrop-list">
        <div className="nfc-file-detail-backdrop-path">
          <ConsoleIcon name="folder" size={14} />
          {ancestors && <><span>{ancestors}</span><ConsoleIcon name="chevron-right" size={13} /></>}
          <b>{folder}</b>
        </div>
        <ul>
          {ordered.slice(first, first + 5).map(item => <li key={item.path} data-current={item === selection || undefined}>
            <MediaThumbnail path={item.path} kind={item.type === 'directory' ? 'directory' : 'file'} />
            <b>{item.name}</b>
            <small>{item.size == null ? workspaceEntryTypes[item.type] : formatBytes(item.size)}</small>
          </li>)}
        </ul>
      </div>
    </div>
  </div>;
}

/** Browse directories and retain selection, search, and pagination in browser history. */
export function FileWorkspace() {
  useTitle('文件空间');
  const [params, setParams] = useSearchParams();
  const directory = directoryParameter(params);
  const location = useLocation();
  const navigate = useNavigate();
  const fromIndex = location.state?.fromIndexSearch === true;
  const searchReturn = useFileSearchReturn();
  const expandSearch = useExpandSearch();
  const [missedIndex, setMissedIndex] = useState<string>();
  const [searchHit, setSearchHit] = useState<{ path: string; scope: string }>();
  const handledIndex = useRef<string>();
  const filter = params.get('search') ?? '';
  const page = Math.max(1, Math.min(100_000, Number.parseInt(params.get('page') ?? '1', 10) || 1));
  const sizeParam = Number(params.get('size'));
  const pageSize = pageSizes.includes(sizeParam) ? sizeParam : 50;
  const overview = new URLSearchParams(params);
  overview.set('view', 'overview');
  const { isMobile, isDesktop } = useResponsive();
  const { density, setDensity, motion, autoHide } = usePaper();
  const motionEnabled = useWorkspaceMotionEnabled() && motion !== 'off';
  const [menu, setMenu] = useState<WorkspaceMenuTarget>();
  const [summaryOutlet, setSummaryOutlet] = useState<HTMLDivElement | null>(null);
  const [compact, setCompact] = useState(false);
  const [showProgress, setShowProgress] = useState(false);
  const { showThumbnails } = useDisplayPreferences();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [locationsOpen, setLocationsOpen] = useState(false);
  const [history, setHistory] = useState<'favorites' | 'recent'>('favorites');
  const [inspectSheet, setInspectSheet] = useState<string | null>(null);
  const [inspectorState, setInspectorState] = useState<'open' | 'closing' | 'closed'>('open');
  const inspectorId = useId();
  const [quickLook, setQuickLook] = useState<{ path: string; scope: string; pickedOnly: boolean } | null>(null);
  const [workflowDirectory, setWorkflowDirectory] = useState<string>();
  const quickLookReturn = useRef<string | null>(null);
  const workspaceArea = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const selectedEntry = useRef<HTMLButtonElement>(null);
  const scrollList = useRef<HTMLDivElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const previousListPosition = useRef<{ scope: string; failed: boolean; top: number }>();
  const multiToggleRef = useRef<HTMLButtonElement>(null);
  const focusAfterMultiToggle = useRef(false);
  const breadcrumbRef = useRef<HTMLDivElement>(null);
  const parentControl = useRef<HTMLButtonElement>(null);
  const favoritesKey = directoryHistoryKey('favorites', user?.id);
  const recentKey = directoryHistoryKey('recent', user?.id);
  const ownerId = user?.id ?? null;
  const lastListing = useRef<{ owner: typeof ownerId; roots: string[]; href: string }>();
  const directoryKey = directory ?? null;
  const listing = useQuery({
    queryKey: ['filesystem', 'workspace', ownerId, directoryKey, page, pageSize, filter],
    queryFn: ({ signal }) => filesystemApi.listDirectory(directory, false, page, pageSize, filter, signal),
    placeholderData: (previous, previousQuery) => {
      const key = previousQuery?.queryKey;
      // Keep the paginator and scroll height for another page of the same result.
      return key?.[2] === ownerId && key[3] === directoryKey && key[6] === filter ? previous : undefined;
    },
  });
  const readError = listing.isError ? getStructuredApiError(listing.error) : undefined;
  const denied = readError?.code === 'DIRECTORY_OUT_OF_SCOPE' || readError?.status === 403;
  // A temporary failure can keep the snapshot. An explicit scope denial must hide it.
  const currentQuery = listing.isError && denied ? { ...listing, data: undefined } : listing;
  const previousHref = lastListing.current?.owner === ownerId && lastListing.current.href !== location.pathname + location.search
    ? lastListing.current.href : '/dashboard';
  const favorites = useQuery({ queryKey: favoritesKey, queryFn: filesystemApi.listFavorites });
  const recent = useQuery({
    queryKey: directoryHistoryKey('recent', user?.id, recentLimit),
    queryFn: () => filesystemApi.listRecent(recentLimit), enabled: history === 'recent' || (isDesktop && Boolean(user)),
  });
  const favorite = useMutation({
    mutationFn: async ({ path, existing }: { path: string; existing?: NonNullable<typeof favorites.data>['items'][number]; origin?: DOMRect }) => {
      if (existing) await filesystemApi.deleteFavorite(existing.id);
      else await filesystemApi.addFavorite(path);
    },
    onSuccess: (_, variables) => favoriteTrail(variables.origin, !variables.existing),
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: favoritesKey }); },
  });
  const current = currentQuery.data?.path;
  const roots = currentQuery.data?.allowed_roots ?? [];
  const displayedRoots = currentQuery.data?.allowed_roots ??
    (lastListing.current?.owner === ownerId ? lastListing.current?.roots : undefined) ?? [];
  const awaitingListing = currentQuery.isPending || currentQuery.isPlaceholderData;
  const refreshFailed = !denied && currentQuery.isRefetchError && !currentQuery.isPlaceholderData;
  const destination = directory ?? displayedRoots[0];
  useEffect(() => {
    setShowProgress(false);
    if (!awaitingListing) return;
    const timer = setTimeout(() => setShowProgress(true), 180);
    return () => clearTimeout(timer);
  }, [awaitingListing, directory, page, filter]);
  useEffect(() => { setCompact(false); setMenu(undefined); }, [directory, page, filter, user?.id]);
  useEffect(() => {
    if (fromIndex || denied) {
      setMenu(undefined);
      setInspectSheet(null);
      setLocationsOpen(false);
      setQuickLook(null);
    }
    if (refreshFailed) setMenu(undefined);
  }, [fromIndex, refreshFailed, denied]);
  const multi = useWorkspaceFileSelection(JSON.stringify([ownerId, destination, filter, denied]),
    currentQuery.isSuccess && !currentQuery.isPlaceholderData ? currentQuery.data.items : undefined,
    page === 1 && currentQuery.data?.total === currentQuery.data?.items.length && currentQuery.data?.has_more === false, ownerId != null && !denied);
  const selectingFiles = multi.files !== null;
  useLayoutEffect(() => {
    if (!focusAfterMultiToggle.current) return;
    focusAfterMultiToggle.current = false;
    const selectAll = scrollList.current?.querySelector<HTMLInputElement>('.nfc-file-check-head input');
    (selectingFiles && selectAll ? selectAll : multiToggleRef.current)?.focus({ preventScroll: true });
  }, [selectingFiles]);
  const pendingBranch = currentQuery.isPending && destination ? buildDirectoryBreadcrumb(destination, displayedRoots) : null;
  const shownDirectory = current ?? (pendingBranch ? destination : undefined);
  const showDesktopInspector = isDesktop && inspectorState === 'open';
  const keepDesktopInspection = showDesktopInspector || (isDesktop && motionEnabled && inspectorState === 'closing');
  const currentBranch = current ? buildDirectoryBreadcrumb(current, roots) : pendingBranch;
  const currentRoot = currentBranch?.baseRoot;
  const reportedParent = currentQuery.data?.parent;
  const parent = reportedParent && buildDirectoryBreadcrumb(reportedParent, roots) ? reportedParent
    : pendingBranch?.segments.length ? pendingBranch.segments.at(-2)?.path ?? pendingBranch.baseRoot : undefined;
  const entries = currentQuery.data?.items ?? [];
  const { workspaceHref, resumed, savePosition, arrival, paramsForDirectory } = useFileWorkspacePosition(
    scrollList, Boolean(currentQuery.data) && !awaitingListing, isDesktop, ownerId, shownDirectory,
  );
  const selectedPath = fromIndex ? params.get('selected') : arrival?.child ?? params.get('selected');
  const selection = entries.find(item => item.path === selectedPath);
  const returnedDirectory = arrival?.child && selection?.path === arrival.child ? selection : undefined;
  const quickLookEntries = showThumbnails && currentQuery.isSuccess && !currentQuery.isPlaceholderData
    ? entries.filter(canQuickLook) : [];
  const quickLookScope = JSON.stringify([ownerId, current, page, pageSize, filter]);
  const fullMotion = motionEnabled && motion === 'full' && !currentQuery.isError;
  usePickFlight(multi.files, fullMotion && showThumbnails && currentQuery.isSuccess && !awaitingListing, quickLookScope);
  useLayoutEffect(() => {
    const list = scrollList.current;
    const previous = previousListPosition.current;
    const scope = JSON.stringify([quickLookScope, selectingFiles]);
    previousListPosition.current = isDesktop && list ? { scope, failed: refreshFailed, top: list.offsetTop } : undefined;
    if (list && isDesktop && previous?.scope === scope && previous.failed !== refreshFailed && list.scrollTop > 0) {
      // Match the scroll offset to the notice's layout change so a row already in view stays put.
      list.scrollTop += list.offsetTop - previous.top;
    }
  }, [isDesktop, quickLookScope, refreshFailed, selectingFiles]);
  const quickLookPath = quickLook?.scope === quickLookScope && quickLookEntries.some(entry => entry.path === quickLook.path)
    ? quickLook.path : null;
  const pickedEntries = quickLookEntries.filter(item => multi.files?.has(item.path));
  const pickedOnly = !!quickLook?.pickedOnly && !!pickedEntries.length;
  const reviewStart = selectingFiles ? quickLookEntries.find(entry => entry.path === selectedPath && multi.files?.has(entry.path))
    ?? quickLookEntries.find(entry => multi.files?.has(entry.path)) ?? quickLookEntries[0] : undefined;
  const inspectedPath = selection?.path ?? current;
  const showInspectionSheet = !isDesktop && inspectSheet !== null && inspectSheet === inspectedPath;
  const canReadOverview = Boolean(inspectedPath && !roots.includes(inspectedPath) && (!selection || selection.type === 'directory') &&
    currentQuery.data && !awaitingListing);
  const overviewRequested = !selectingFiles && canReadOverview && (isDesktop ? showDesktopInspector : showInspectionSheet);
  const directoryOverview = useQuery({
    queryKey: ['filesystem', 'directory-overview', ownerId, inspectedPath, selection?.mtime_ns],
    queryFn: () => inspectedPath ? filesystemApi.directoryOverview(inspectedPath) : null,
    enabled: overviewRequested && !refreshFailed, retry: false, staleTime: 15_000, gcTime: 60_000,
  });
  const menuEntry = menu && !awaitingListing && !currentQuery.isError
    ? entries.find(item => item.path === menu.entry.path && item.type === menu.entry.type) : undefined;
  const menuFavorite = favorites.data?.items.find(item => item.path === menuEntry?.path);
  const currentFavorite = favorites.data?.items.find(item => item.path === current);
  const favoriteItem = favorites.data?.items.find(item => item.path === inspectedPath);
  const currentListView = !showThumbnails || params.get('layout') !== 'grid';
  const transitions = useFileTransitions({ list: scrollList, enabled: fullMotion, listView: currentListView,
    owner: ownerId, thumbnails: showThumbnails,
    selected: selectedEntry, selectedPath, directory: current, ready: !!current && !awaitingListing });
  const fileWorkspaceReturn = workspaceHref(returnedDirectory?.path);
  const returnState = { fileWorkspaceReturn };

  useEffect(() => {
    if (currentQuery.data && !currentQuery.isPlaceholderData) {
      lastListing.current = { owner: ownerId, roots: currentQuery.data.allowed_roots, href: fileWorkspaceReturn };
    }
  }, [ownerId, currentQuery.data, currentQuery.isPlaceholderData, fileWorkspaceReturn]);

  useEffect(() => {
    if (quickLook && !quickLookPath) setQuickLook(null);
  }, [quickLook, quickLookPath]);

  useEffect(() => {
    if (inspectorState !== 'closing') return;
    if (!motionEnabled || !isDesktop) {
      setInspectorState('closed');
      return;
    }
    // A coalesced layout update can skip transitionend, so release the hidden content anyway.
    const fallback = setTimeout(() => setInspectorState('closed'), 350);
    return () => clearTimeout(fallback);
  }, [inspectorState, isDesktop, motionEnabled]);

  useLayoutEffect(() => {
    if (!arrival || fromIndex) return;
    // The app shell restores its surrounding pane first, then the file list can receive focus.
    const focusArrival = () => {
      const row = arrival.child ? selectedEntry.current : null;
      const target = row ?? (arrival.direction === 'in' ? parentControl.current : null) ?? headingRef.current;
      target?.focus({ preventScroll: true });
      row?.scrollIntoView?.({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    };
    if (typeof window.requestAnimationFrame !== 'function') { focusArrival(); return; }
    const frame = window.requestAnimationFrame(focusArrival);
    return () => window.cancelAnimationFrame(frame);
  }, [arrival, fromIndex]);

  // An index hit may be outside the current page. Resolve it once against the real
  // listing and never open a sibling with a similar name, or a placeholder result.
  useEffect(() => {
    if (!fromIndex || handledIndex.current === location.key || awaitingListing || currentQuery.isFetching) return;
    if (!currentQuery.isSuccess) return;
    handledIndex.current = location.key;
    const target = params.get('selected');
    const name = target?.split('/').pop();
    const parentPath = target?.slice(0, target.lastIndexOf('/')) || '/';
    const next = new URLSearchParams(params);
    if (!selection && target && name && parentPath === current && (filter !== name || page !== 1)) {
      next.set('search', name);
      next.delete('page');
      setParams(next, { replace: true, state: location.state });
      return;
    }
    const state = { ...location.state };
    delete state.fromIndexSearch;
    if (selection) {
      setMissedIndex(undefined);
      setSearchHit({ path: selection.path, scope: quickLookScope });
      if (selectingFiles) multi.exit();
      setInspectorState('open');
      // Leave the matched row and the way back visible on a phone.
      if (!isDesktop) setInspectSheet(searchReturn ? null : selection.path);
    } else {
      next.delete('selected');
      setMissedIndex(next.toString());
    }
    navigate({ pathname: location.pathname, search: next.toString(), hash: location.hash }, { replace: true, state });
  }, [fromIndex, location, awaitingListing, currentQuery.isFetching, currentQuery.isSuccess, params, selection,
    current, filter, page, setParams, navigate, selectingFiles, multi, isDesktop, quickLookScope, searchReturn]);

  // Reveal only the row resolved against this account's live listing. A second search supersedes the first.
  useLayoutEffect(() => {
    if (!searchHit) return;
    const row = selectedEntry.current;
    if (searchHit.scope !== quickLookScope || !row || row.dataset?.workspaceEntry !== searchHit.path ||
      searchHit.path !== selectedPath || currentQuery.isError || selectingFiles) {
      setSearchHit(undefined);
      return;
    }
    const reveal = () => {
      if (isDesktop) row.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: isDesktop ? 'nearest' : 'center', inline: 'nearest', behavior: 'instant' });
      row.dataset.searchHit = 'true';
    };
    const frame = window.requestAnimationFrame?.(reveal);
    if (frame === undefined) reveal();
    const timer = setTimeout(() => setSearchHit(undefined), 1900);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      clearTimeout(timer);
      delete row.dataset.searchHit;
    };
  }, [searchHit, quickLookScope, currentQuery.isError, selectingFiles, selectedPath, isDesktop]);

  useEffect(() => {
    const breadcrumb = breadcrumbRef.current;
    if (breadcrumb) breadcrumb.scrollLeft = breadcrumb.scrollWidth;
  }, [shownDirectory, isMobile]);

  /** Navigate only with paths provided by the backend or its directory breadcrumb. */
  function openDirectory(path: string) {
    setInspectSheet(null);
    setQuickLook(null);
    setMenu(undefined);
    setLocationsOpen(false);
    if (path === current && !filter && page === 1 && !selectedPath) return;
    savePosition();
    transitions.captureFolder(path);
    setParams(paramsForDirectory(path, !awaitingListing && entries.some(entry => entry.path === path && entry.type === 'directory')));
    if (user) void filesystemApi.recordRecent([path]).then(() =>
      queryClient.invalidateQueries({ queryKey: recentKey }), () => {});
  }

  /** Selection replaces only the current history entry; opening a directory pushes a new entry. */
  function selectEntry(entry: DirectoryItem) {
    setInspectorState('open');
    if (selectedPath === entry.path) return;
    transitions.captureSelection(entry.path);
    savePosition();
    setParams(previous => {
      const next = new URLSearchParams(previous);
      next.set('selected', entry.path);
      return next;
    }, { replace: true });
  }

  /** Remember the exact opener for touch browsers that don't focus a tapped button. */
  function inspect(entry: DirectoryItem, trigger?: HTMLButtonElement) {
    if (!isDesktop) trigger?.focus?.({ preventScroll: true });
    setInspectSheet(entry.path);
    selectEntry(entry);
  }

  /** Keep the row selection in sync for mouse, keyboard and touch navigation. */
  function openQuickLook(entry: DirectoryItem) {
    showViewer(entry, false);
  }

  function showViewer(entry: DirectoryItem, onlyPicks: boolean) {
    if (!quickLookEntries.some(candidate => candidate.path === entry.path)) return;
    quickLookReturn.current = entry.path;
    setInspectSheet(null);
    selectEntry(entry);
    setQuickLook({ path: entry.path, scope: quickLookScope, pickedOnly: onlyPicks });
  }

  function changeLookScope(onlyPicks: boolean) {
    const candidates = onlyPicks ? pickedEntries : quickLookEntries;
    const next = candidates.find(item => item.path === quickLookPath) ?? candidates[0];
    if (next) showViewer(next, onlyPicks);
  }

  /** Apply a pick only to the live file shown in the viewer's current page and scope. */
  function toggleQuickLookPick(entry: DirectoryItem) {
    if (entry.path !== quickLookPath) return;
    const currentEntry = quickLookEntries.find(item => item.path === entry.path);
    if (!currentEntry) return;
    if (pickedOnly) {
      const at = pickedEntries.findIndex(item => item.path === currentEntry.path);
      if (at < 0) return;
      const next = pickedEntries[at + 1] ?? pickedEntries[at - 1];
      showViewer(next ?? currentEntry, !!next);
    }
    multi.change([currentEntry], !multi.files?.has(currentEntry.path));
  }

  /** Return to the last previewed file even when the overlay was opened from another row. */
  function restoreQuickLookFocus() {
    const row = Array.from(scrollList.current?.querySelectorAll<HTMLButtonElement>('button[data-workspace-entry]') ?? [])
      .find(candidate => candidate.dataset.workspaceEntry === quickLookReturn.current && !candidate.disabled);
    quickLookReturn.current = null;
    (row ?? headingRef.current)?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
  }

  /** Keep stale selections out of a different filtered page. */
  function changeList(search: string, nextPage: number, size: number) {
    savePosition();
    setInspectSheet(null);
    setQuickLook(null);
    setParams(previous => {
      const next = new URLSearchParams(previous);
      next.delete('selected');
      if (search) next.set('search', search); else next.delete('search');
      if (nextPage > 1) next.set('page', String(nextPage)); else next.delete('page');
      if (size === 50) next.delete('size'); else next.set('size', String(size));
      return next;
    });
  }

  /** Keep the reading layout in the same history entry as the directory and selection. */
  function changeLayout(grid: boolean) {
    if (grid === (params.get('layout') === 'grid')) return;
    transitions.captureLayout();
    savePosition();
    setParams(previous => {
      const next = new URLSearchParams(previous);
      if (grid) next.set('layout', 'grid'); else next.delete('layout');
      return next;
    }, { replace: true });
  }

  /** Return focus to the selected row before its detail controls become inert. */
  function closeInspector() {
    (selectedEntry.current ?? headingRef.current)?.focus({ preventScroll: true });
    setInspectorState(motionEnabled ? 'closing' : 'closed');
  }

  /** Reuse the same directory actions whether history is split into sections or shown in tabs. */
  function historyRows(kind: 'favorites' | 'recent') {
    const source = kind === 'favorites' ? favorites : recent;
    if (source.isPending) return <p role="status">正在读取…</p>;
    if (source.isError) return <ConsoleButton size="sm" variant="ghost" onClick={() => { void source.refetch(); }}>重试</ConsoleButton>;
    return source.data.items.length ? source.data.items.map(item => (
      <button key={item.path} type="button" title={item.path} disabled={!item.exists}
        aria-current={!currentRoot && current === item.path ? 'location' : undefined}
        onClick={() => openDirectory(item.path)}>
        <ConsoleIcon name={kind === 'favorites' ? 'star' : 'history'} size={15} />
        <span>{('label' in item && item.label) || pathName(item.path)}</span>
      </button>
    )) : <p>{kind === 'favorites' ? '还没有收藏' : '没有最近访问'}</p>;
  }

  const directoryInspection = Boolean(inspectedPath && (!selection || selection.type === 'directory'));
  function organizerAction(path: string | undefined, label: string, className?: string) {
    const contents = <><ConsoleIcon name="layers" size={16} /> {label}</>;
    if (refreshFailed || awaitingListing) {
      return <button type="button" className={className} disabled>{contents}</button>;
    }
    return <Link className={className} to={path ? organizerLink(path) : '/batch?operation=media-organize'}
      state={returnState} onClick={savePosition}>{contents}</Link>;
  }
  const runWorkflow = directoryInspection && inspectedPath && currentQuery.isSuccess && !currentQuery.isPlaceholderData &&
    <ConsoleButton size="sm" variant={isDesktop ? 'ghost' : 'primary'} leadingIcon={<ConsoleIcon name="workflow" size={15} />}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        savePosition();
        setLocationsOpen(false);
        setWorkflowDirectory(inspectedPath);
      }}>运行工作流</ConsoleButton>;
  const compareDirectories = <Link to="/directory-diff"><ConsoleIcon name="git-compare" size={16} />双目录对比</Link>;
  const scanDuplicates = <Link to="/scans"><ConsoleIcon name="search" size={16} />精确去重</Link>;
  const openOverview = <Link className="nfc-file-workspace-overview" to={'/dashboard?' + overview}>
    <ConsoleIcon name="activity" size={16} />运行概览
  </Link>;
  const locations = <div className="nfc-file-workspace-locations">
    <section className="paper-file-density" aria-label="文件显示设置">
      <h2>列表密度</h2>
      <div>{([['compact', '紧凑'], ['normal', '标准'], ['loose', '舒适']] as const).map(([id, label]) =>
        <button type="button" key={id} aria-pressed={density === id} onClick={() => setDensity(id)}>{label}</button>)}</div>
      <ThumbnailSwitch />
      {!isDesktop && <button type="button" disabled={!current} onClick={() => { setLocationsOpen(false); setInspectSheet(inspectedPath ?? null); }}>
        <ConsoleIcon name="panel-right" size={16} />查看详情</button>}
    </section>
    <section aria-label="允许的根目录">
      <h2>存储位置</h2>
      {displayedRoots.map(root => <Fragment key={root}>
        <button type="button" title={root} aria-current={shownDirectory === root ? 'location' : undefined}
          onClick={() => openDirectory(root)}><ConsoleIcon name="hard-drive" size={16} /><span>{pathName(root)}</span></button>
        {shownDirectory && shownDirectory !== root && currentRoot === (root.replace(/\/+$/, '') || '/') &&
          (isDesktop ? currentBranch?.segments.map(({ name, path }, index) => (
            <button key={path} type="button" title={path} aria-current={path === shownDirectory ? 'location' : undefined}
              style={{ paddingInlineStart: 18 + 8 * Math.min(index, 3) }} onClick={() => openDirectory(path)}>
              <ConsoleIcon name={path === shownDirectory ? 'folder-open' : 'folder'} size={15} /><span>{name}</span>
            </button>
          )) : <button type="button" title={shownDirectory} aria-current="location" className="nfc-file-workspace-current-location"
            onClick={() => openDirectory(shownDirectory)}><ConsoleIcon name="folder" size={16} /><span>{pathName(shownDirectory)}</span></button>)}
      </Fragment>)}
    </section>
    {isDesktop ? <>
      <section aria-label="收藏目录"><h2>收藏</h2>{historyRows('favorites')}</section>
      {recent.data?.items.length !== 0 && <section aria-label="最近访问"><h2>最近使用</h2>{historyRows('recent')}</section>}
    </> : <section aria-label="目录访问记录">
      <div className="nfc-file-workspace-segment" role="group" aria-label="目录访问来源">
        <button type="button" aria-pressed={history === 'favorites'} onClick={() => setHistory('favorites')}>收藏</button>
        <button type="button" aria-pressed={history === 'recent'} onClick={() => setHistory('recent')}>最近使用</button>
      </div>
      {historyRows(history)}
    </section>}
    <section aria-label="文件工具">
      <h2>{isDesktop ? '相关操作' : '工作区'}</h2>
      {organizerAction(current, '整理预览')}
      {!isDesktop && <>{compareDirectories}{scanDuplicates}</>}
      <Link to="/tasks" state={returnState} onClick={savePosition}><ConsoleIcon name="clock" size={16} /> 任务记录</Link>
      {runWorkflow}
      {isDesktop ? <>
        <details className="nfc-file-workspace-location-tools">
          <summary><ConsoleIcon name="ellipsis" size={16} />更多工具</summary>
          {compareDirectories}{scanDuplicates}{openOverview}
        </details>
      </> : openOverview}
    </section>
  </div>;
  const extraActions = directoryInspection && inspectedPath && favorites.isSuccess &&
    <ConsoleOverflowActions key={inspectedPath} placement={isDesktop ? 'top' : 'bottom'}>{() => <>
      <ConsoleButton size="sm" variant="ghost" aria-pressed={Boolean(favoriteItem)} disabled={favorite.isPending || refreshFailed || awaitingListing}
        leadingIcon={<ConsoleIcon name="star" size={16} />}
        onClick={event => favorite.mutate({ path: inspectedPath, existing: favoriteItem, origin: event?.currentTarget?.getBoundingClientRect?.() })}>
        {favoriteItem ? '取消收藏' : '收藏目录'}
      </ConsoleButton>
      {favorite.isError && favorite.variables?.path === inspectedPath && <p className="nfc-file-workspace-copy-error" role="alert">
        {getStructuredApiError(favorite.error).message}
      </p>}
    </>}</ConsoleOverflowActions>;
  const inspectionActions = directoryInspection && inspectedPath ? <>
    {selection && <ConsoleButton size="sm" variant={isDesktop ? 'primary' : 'secondary'} onClick={() => openDirectory(inspectedPath)}
      leadingIcon={<ConsoleIcon name="folder-open" size={16} />}>打开目录</ConsoleButton>}
    {organizerAction(inspectedPath, '预览整理', 'nfc-file-workspace-action')}
  </> : selection && quickLookEntries.includes(selection) ? <ConsoleButton variant="primary" size="sm"
    leadingIcon={<ConsoleIcon name="image" size={16} />} onClick={() => openQuickLook(selection)}>快速查看</ConsoleButton> : null;

  const cachedOverview = canReadOverview ? directoryOverview.data?.overview ?? selection?.overview : undefined;
  const actualOverview = (isDesktop ? keepDesktopInspection : showInspectionSheet) ? cachedOverview : undefined;
  // Never fan out preview reads over an entire NAS directory. Reuse only a fresh,
  // account-scoped cache entry with the same path and modification timestamp.
  const summaries = new Map<string, { contents: string; size: string }>();
  for (const item of entries) {
    if (item.type !== 'directory') continue;
    const cached = item.mtime_ns == null ? undefined : queryClient.getQueryState<{ overview: DirectoryOverview | null }>(
      ['filesystem', 'directory-overview', ownerId, item.path, item.mtime_ns]);
    const fresh = cached && !cached.isInvalidated && cached.status === 'success' && Date.now() - cached.dataUpdatedAt < 15_000;
    const value = (item === selection ? cachedOverview : undefined) ?? item.overview ?? (fresh ? cached.data?.overview : null);
    if (value) summaries.set(item.path, { contents: overviewContents(value, true), size: formatBytes(value.total_bytes) });
  }
  const inspectorFavorite = isDesktop && directoryInspection && inspectedPath && favorites.isSuccess &&
    <button type="button" className="nfc-file-workspace-icon" aria-pressed={Boolean(favoriteItem)}
      disabled={favorite.isPending || refreshFailed || awaitingListing} aria-label={favoriteItem ? '取消收藏' : '收藏目录'}
      title={favoriteItem ? '取消收藏' : '收藏目录'}
      onClick={event => favorite.mutate({ path: inspectedPath, existing: favoriteItem, origin: event?.currentTarget?.getBoundingClientRect?.() })}>
      <ConsoleIcon name="star" size={16} />
    </button>;
  const inspection = current && <WorkspaceInspection current={current} entry={selection} account={ownerId}
    overview={actualOverview} titleActions={inspectorFavorite}
    openCover={selection && quickLookEntries.includes(selection) ? () => openQuickLook(selection) : undefined}
    recentTask={overviewRequested && ownerId !== null && inspectedPath &&
      <DirectoryRecentTaskCard key={JSON.stringify([ownerId, inspectedPath])} path={inspectedPath} account={String(ownerId)}
        fallbackFocus={() => selectedEntry.current ?? headingRef.current} />}
    actionError={isDesktop && favorite.isError && favorite.variables?.path === inspectedPath
      ? getStructuredApiError(favorite.error).message : undefined}
    storageRoot={!selection && roots.includes(current)} actions={isDesktop ? inspectionActions : undefined}
    pointerArea={isDesktop ? workspaceArea : undefined}
    onClose={isDesktop ? closeInspector : undefined} mobile={isMobile} />;

  const parentAction = parent && <button type="button" ref={parentControl} className="nfc-file-workspace-parent"
    aria-label="返回上一级" title="返回上一级" onClick={() => openDirectory(parent)}>
    <ArrowUp size={17} /><span>返回上一级</span>
  </button>;
  const locationsAction = <button type="button" className="nfc-file-workspace-icon paper-file-options" aria-label="文件工具与位置" title="文件工具与位置"
    onClick={() => setLocationsOpen(true)}>{isMobile ? <Ellipsis size={19} /> : <SlidersHorizontal size={17} />}</button>;
  const locationBar = <div className="nfc-file-workspace-location-bar">
    <div className="nfc-file-workspace-breadcrumb" ref={breadcrumbRef}>
      {shownDirectory && <PathBreadcrumb key={JSON.stringify([ownerId, shownDirectory])} currentPath={shownDirectory}
        allowedRoots={displayedRoots} onNavigate={openDirectory} renderSegment={(segment, parentPath, currentSegment) =>
          <WorkspaceBreadcrumbSegment {...segment} current={currentSegment} parent={parentPath} account={ownerId} onNavigate={openDirectory} />} />}
    </div>
    {awaitingListing && showProgress && <span className="nfc-file-workspace-location-status" role="status">
      <i aria-hidden="true" />{currentQuery.isPlaceholderData ? '正在读取' : '正在打开'}
    </span>}
  </div>;
  const search = <WorkspaceSearch key={directory ?? 'root'} initialValue={filter}
    onSearch={value => changeList(value, 1, pageSize)} />;

  /** Refresh the displayed directory and the related inspector data through their existing queries. */
  function refreshDirectory() {
    if (currentQuery.isFetching) return;
    const listing = currentQuery.refetch();
    if (overviewRequested && !directoryOverview.isFetching) void directoryOverview.refetch();
    if (overviewRequested && ownerId !== null) {
      void queryClient.invalidateQueries({ queryKey: directoryRecentTaskKey(String(ownerId), inspectedPath) });
    }
    return listing;
  }

  /** Preserve keyboard focus when a successful retry removes its notice. */
  async function retryRefresh(button?: HTMLButtonElement) {
    const result = await refreshDirectory();
    if (result?.isSuccess && button && document.activeElement === button) {
      (refreshButton.current ?? multiToggleRef.current)?.focus({ preventScroll: true });
    }
  }

  const refreshControl = (
    <button ref={refreshButton} type="button" className="nfc-file-workspace-icon" aria-label="刷新目录" title="刷新目录"
      aria-disabled={currentQuery.isFetching} aria-busy={currentQuery.isFetching || undefined}
      onClick={() => { void refreshDirectory(); }}>
      <ConsoleIcon name="refresh" size={16} />
    </button>
  );
  const viewControls = (
    <div className="nfc-file-workspace-view" role="group" aria-label="目录显示方式">
      <button type="button" aria-label="列表视图" title="列表视图" aria-pressed={currentListView} onClick={() => changeLayout(false)}>
        <List size={18} />
      </button>
      <button type="button" aria-label="网格视图" title="网格视图" aria-pressed={!currentListView} disabled={!showThumbnails}
        onClick={() => changeLayout(true)}><LayoutGrid size={17} /></button>
    </div>
  );
  const thumbnailControl = <ThumbnailSwitch compact />;
  const detailLabel = showDesktopInspector ? '收起详情' : '显示详情';
  const detailControl = (current || awaitingListing) && <button type="button" className="nfc-file-workspace-icon" aria-label={isDesktop ? detailLabel : '详情'}
      disabled={!current}
      title={detailLabel} aria-controls={isDesktop ? inspectorId : undefined}
      aria-expanded={isDesktop ? showDesktopInspector : showInspectionSheet}
      onClick={event => {
        if (isDesktop) {
          event?.currentTarget.focus({ preventScroll: true });
          setInspectorState(showDesktopInspector ? (motionEnabled ? 'closing' : 'closed') : 'open');
        } else {
          event?.currentTarget.focus({ preventScroll: true });
          setInspectSheet(inspectedPath ?? null);
        }
      }}><ConsoleIcon name="panel-right" size={17} /></button>;
  const multiToggle = <ConsoleButton ref={multiToggleRef} size="sm" variant="ghost" aria-label={selectingFiles ? '退出多选' : '多选文件'}
    aria-pressed={selectingFiles} disabled={!selectingFiles && (awaitingListing || refreshFailed || !entries.some(item => item.type === 'file'))}
    leadingIcon={<ConsoleIcon name={selectingFiles ? 'x' : 'list-checks'} size={15} />}
    onClick={() => {
      focusAfterMultiToggle.current = true;
      if (selectingFiles) multi.exit();
      else { setInspectorState('open'); setInspectSheet(null); setQuickLook(null); multi.clear(); }
    }}>{selectingFiles ? '退出多选' : '多选'}</ConsoleButton>;
  const toolbar = <div className="nfc-file-workspace-toolbar" role="group" aria-label="文件空间工具">
    <h2 className="nfc-file-workspace-toolbar-title">文件清单</h2>
    <div className="nfc-file-workspace-tools">{!isMobile && parentAction}{search}
      <div className="nfc-file-workspace-controls">
        {multiToggle}{refreshControl}{viewControls}{thumbnailControl}{locationsAction}{detailControl}
      </div>
    </div>
  </div>;
  const returnNotice = returnedDirectory && <span className="nfc-file-workspace-return-notice"
    role="status" title={returnedDirectory.path}>
    <ConsoleIcon name="arrow-left" size={12} /><span>已定位到{returnedDirectory.name}</span>
  </span>;
  const complete = page === 1 && !currentQuery.data?.has_more && entries.length === currentQuery.data?.total;
  const typeCounts = complete ? ([['directory', '目录'], ['file', '文件'], ['symlink', '链接']] as const)
    .map(([type, label]) => ({ label, count: entries.filter(item => item.type === type).length }))
    .filter(item => item.count).map(item => `${item.count.toLocaleString()} 个${item.label}`).join(' · ') : '';
  const count = currentQuery.data && <p className="nfc-file-workspace-count" role="status">
    <span>{!filter && typeCounts ? typeCounts : `${filter ? '找到 ' : ''}${currentQuery.data.total.toLocaleString()} 项`}</span>
    {(selection || resumed) && <span className="nfc-file-workspace-selection-note">
      {selection && <span>已选 1 项</span>}
      {!isDesktop && returnNotice}
      {!returnNotice && resumed && <span className="nfc-file-workspace-resumed">已回到上次位置</span>}
    </span>}
  </p>;
  const pagination = currentQuery.data && currentQuery.data.total > (page === 1 ? pageSizes[0] : 0) && <ConsolePagination
    page={page} pageSize={pageSize} pageSizes={pageSizes} total={currentQuery.data.total}
    onChange={(next, size) => changeList(filter, next, size)} />;

  const empty = !awaitingListing && !currentQuery.isError && currentQuery.data?.total === 0 && !filter;
  const rootLocation = current && roots.includes(current) && !filter && !awaitingListing ? current : null;
  const title = rootLocation && (isMobile || directory) ? '存储位置' : shownDirectory && (!isDesktop || directory) ? pathName(shownDirectory) : '文件空间';
  function scrollWorkspace() {
    savePosition();
    const el = scrollList.current;
    if (!el || !isDesktop || !autoHide) return;
    if (el.scrollTop > 96 && el.scrollHeight - el.clientHeight > 190) setCompact(true);
    else if (el.scrollTop < 12) setCompact(false);
  }

  return <section ref={workspaceArea} className="nfc-operations-page nfc-file-workspace" aria-label="文件空间"
    data-multi-select={selectingFiles || undefined} data-compact-heading={isDesktop && autoHide && compact || undefined}
    onKeyDown={event => {
      if (event.key === '/' && !event.ctrlKey && !event.altKey && !event.metaKey && !(event.target as Element).closest('input, textarea, [role="dialog"]')) {
        event.preventDefault(); workspaceArea.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
      }
      if (selectingFiles && !quickLookPath && event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing &&
          !(event.target instanceof HTMLInputElement && event.target.type === 'search')) {
        event.preventDefault();
        focusAfterMultiToggle.current = true;
        multi.exit();
      }
    }}>
    <header className="paper-file-heading">
      <div className="paper-file-title">
        <div><h1 ref={headingRef} tabIndex={-1} title={title}>{title}</h1>
          {current && !awaitingListing && favorites.isSuccess && <button type="button" className="paper-file-star" aria-pressed={!!currentFavorite}
            aria-label={currentFavorite ? '取消收藏当前目录' : '收藏当前目录'} disabled={favorite.isPending || refreshFailed}
            onClick={event => favorite.mutate({ path: current, existing: currentFavorite, origin: event?.currentTarget?.getBoundingClientRect?.() })}><Star size={20} /></button>}
        </div>
        {locationBar}
      </div>
      <PaperScene offline={!denied && (refreshFailed || readError?.status === 0 || (readError?.status ?? 0) >= 500)} variant={empty ? 'empty' : undefined} />
    </header>
    {isMobile && rootLocation && !selectingFiles && <section className="paper-storage-location" aria-label="存储位置详情">
      <div>
        <span><ConsoleIcon name={refreshFailed ? 'wifi-off' : 'hard-drive'} size={15} />{refreshFailed ? '上次读取' : '存储根目录'}</span>
        <strong title={rootLocation}>{pathName(rootLocation)}</strong>
        <small>{currentQuery.data?.total.toLocaleString()} 项</small>
        <Link to="/dashboard?view=overview">运行概览<ConsoleIcon name="chevron-right" size={14} /></Link>
      </div>
      <StoragePreview label={pathName(rootLocation)} interactive />
    </section>}
    {favorite.isError && (!showDesktopInspector || favorite.variables?.path !== inspectedPath) && <p role="alert">{getStructuredApiError(favorite.error).message}</p>}
    <div className="paper-mobile-place" />
    <div className="nfc-file-workspace-window" data-loading={awaitingListing && showProgress || undefined}>
      {!isDesktop && toolbar}
      <div className={'nfc-file-workspace-panes' + (showDesktopInspector ? ' has-inspector' : '')}
        onTransitionEnd={event => {
          if (inspectorState === 'closing' && event.target === event.currentTarget && event.propertyName === 'grid-template-columns') {
            setInspectorState('closed');
          }
        }}>
        <section className="nfc-file-workspace-center" aria-label="当前目录">
          {isDesktop && toolbar}
          {!isDesktop && <div className="paper-file-count">{count}{currentListView && !selectingFiles && <span>修改时间</span>}</div>}
          {missedIndex === params.toString() && !selection && !awaitingListing && !currentQuery.isError &&
            <div className="nfc-file-workspace-refresh-notice" role="status">
              <TriangleAlert size={17} /><div>未在原目录找到此项，索引可能已过期。</div>
              <Link to="/indexes">查看索引</Link>
              <button type="button" onClick={() => setMissedIndex(undefined)}>关闭</button>
            </div>}
          {refreshFailed && <div className="nfc-file-workspace-refresh-notice">
            <TriangleAlert size={17} aria-hidden="true" />
            <div role="status">
              <strong>目录刷新失败</strong>
              <p>{selectingFiles
                ? `正在显示 ${directoryReadTime.format(currentQuery.dataUpdatedAt)} 的目录。已保留所选文件，刷新成功后可继续批量重命名。`
                : `当前显示 ${directoryReadTime.format(currentQuery.dataUpdatedAt)} 读取的文件。刷新成功后可继续批量操作。`}</p>
            </div>
            <ConsoleButton size="sm" aria-label="重试刷新目录" aria-disabled={currentQuery.isFetching || undefined}
              aria-busy={currentQuery.isFetching || undefined} onClick={event => retryRefresh(event?.currentTarget)}>
              {currentQuery.isFetching ? '重试中' : '重试'}
            </ConsoleButton>
          </div>}
          {searchReturn && selection && !selectingFiles && !awaitingListing && !currentQuery.isError &&
            <div className="paper-search-return">
              <button type="button" onClick={searchReturn.restore}><CornerUpLeft size={15} />返回搜索</button>
              <span title={searchReturn.term}>{searchReturn.term ? `「${searchReturn.term}」` : '全部文件'}</span>
              <button type="button" aria-label="结束本次查找" onClick={() => {
                searchReturn.dismiss();
                selectedEntry.current?.focus({ preventScroll: true });
              }}><X size={16} /></button>
            </div>}
          <div className="nfc-file-workspace-list-scroll" ref={scrollList} onScroll={scrollWorkspace}
            data-folder-direction={motionEnabled ? arrival?.direction : undefined}
            tabIndex={isDesktop ? 0 : undefined} role="region" aria-label="文件列表" aria-busy={awaitingListing || undefined}>
            {currentQuery.isPending ? showProgress && <WorkspaceEntriesLoading list={currentListView} /> : currentQuery.isError && !currentQuery.data ?
              <div className="nfc-file-workspace-error" role="alert">
                {denied ? <div className="paper-scope-warning">
                  <span className="paper-bubble"><FolderLock size={20} /></span>
                  <div><strong>{readError?.code === 'DIRECTORY_OUT_OF_SCOPE' ? '目录超出允许访问范围' : '暂无此目录的访问权限'}</strong>
                    <p>{directory}</p>
                    <Link to="/settings#safety" state={{ fileWorkspaceReturn: previousHref }}>查看允许目录 <ConsoleIcon name="arrow-right" size={14} /></Link>
                  </div>
                </div> : <><strong>无法读取此目录</strong><p>{readError?.message}</p></>}
                {fromIndex && readError?.status === 404 && <p>原目录可能已移动，<Link to="/indexes">请检查索引</Link>。</p>}
                <ConsoleButton size="sm" loading={currentQuery.isFetching}
                  onClick={() => { void currentQuery.refetch(); }}>重试</ConsoleButton>
                {params.size > 0 && <ConsoleButton size="sm" variant="ghost" onClick={() => denied ? navigate(previousHref, { replace: true }) : setParams({})}>
                  {denied && previousHref !== '/dashboard' ? '返回原目录' : '返回文件空间'}
                </ConsoleButton>}
              </div> : multi.files && entries.length ? <WorkspaceSelectionList key={JSON.stringify([page, pageSize])}
                grid={!currentListView} entries={entries} disabled={awaitingListing || currentQuery.isError} selected={multi.files} onCheck={multi.change}
                onQuickLook={showThumbnails ? openQuickLook : undefined} /> :
              entries.length ? <WorkspaceEntries key={current} entries={entries} list={currentListView}
                returnedPath={returnedDirectory?.path}
                selectedPath={selectedPath} selectedRef={selectedEntry} pending={currentQuery.isPlaceholderData}
                desktop={isDesktop} directorySummaries={summaries}
                onMenu={!refreshFailed ? target => { selectEntry(target.entry); setMenu(target); } : undefined}
                openOnClick={isMobile} quickLookEnabled={showThumbnails && !refreshFailed} onOpen={openDirectory}
                onInspect={inspect} onSelect={selectEntry} onQuickLook={openQuickLook} /> :
              <ConsoleEmpty title={currentQuery.data?.total ? '此页已没有项目'
              : filter ? '当前目录里没有找到匹配项' : '这个目录里还没有项目'}
              action={filter ? <div className="paper-search-expand">
                {!currentQuery.data?.total && <ConsoleButton variant="primary" leadingIcon={<Search size={16} />}
                  onClick={() => expandSearch(filter)}>在全部文件中搜索</ConsoleButton>}
                <ConsoleButton variant="ghost" onClick={() => changeList('', 1, pageSize)}>清除搜索</ConsoleButton>
              </div> : undefined} />}
          </div>
          {multi.files ? <>
            {currentQuery.data && currentQuery.data.total > pageSize && pagination}
            <WorkspaceSelectionActions currentFiles={entries} onExit={() => { focusAfterMultiToggle.current = true; multi.exit(); }} onCheck={multi.change}
              onPreview={reviewStart ? () => showViewer(reviewStart, pickedEntries.length > 0) : undefined} outlet={showDesktopInspector ? summaryOutlet : null} onRemove={multi.removeFromReview} receipt={multi.receipt} onUndo={multi.restoreRemoval} onExpire={multi.clearReceipt}
              selected={multi.files} directory={current ?? ''} mobile={isMobile}
              disabled={!current || awaitingListing || currentQuery.isError} fileWorkspaceReturn={fileWorkspaceReturn}
              onClear={() => {
                multi.clear();
                multiToggleRef.current?.focus({ preventScroll: true });
              }} onNavigate={() => { multi.rememberForRename(); savePosition(); }} />
          </> : isDesktop ? <footer className="nfc-file-workspace-list-footer">
            {count ?? (awaitingListing ? <span className="nfc-file-workspace-count">正在读取{shownDirectory ? pathName(shownDirectory) : '目录'}</span> : null)}
            {returnNotice ?? (entries.length > 0 && <span className="nfc-file-workspace-preview-hint">
              <kbd>↑</kbd> <kbd>↓</kbd> 切换选择
              {selection?.type === 'directory' && <> <kbd>Enter</kbd> 打开</>}
              {selection && quickLookEntries.includes(selection) && <> <kbd>空格</kbd> 预览</>}
            </span>)}{pagination}</footer> : pagination}
        </section>
        {isDesktop && <aside id={inspectorId} className="nfc-file-workspace-inspector" aria-label="目录详情"
          aria-hidden={!showDesktopInspector || undefined} {...(showDesktopInspector ? {} : { inert: '' })}>
          {keepDesktopInspection && (multi.files ? <WorkspaceSummary selected={multi.files} onClear={multi.clear}
            receipt={multi.receipt} onUndo={multi.restoreRemoval} onRemove={multi.removeFromReview} actionsRef={setSummaryOutlet} /> : inspection ?? <div className="nfc-file-workspace-detail">
            <header className="nfc-file-workspace-inspector-bar">
              <span>目录详情</span>
              <button type="button" className="nfc-file-workspace-icon" aria-label="关闭目录详情" onClick={closeInspector}>
                <ConsoleIcon name="x" size={17} />
              </button>
            </header>
            <div className="nfc-file-workspace-detail-body">
              {awaitingListing && <div className="nfc-file-workspace-placeholder-cover" aria-hidden="true" />}
              {shownDirectory && <div className="nfc-file-workspace-detail-identity">
                <span className="nfc-file-workspace-detail-icon"><ConsoleIcon name="folder" size={20} /></span>
                <div><h2>{pathName(shownDirectory)}</h2><span>目录</span></div>
              </div>}
              {shownDirectory && <dl><div><dt>所在路径</dt><dd><CodePath value={shownDirectory} copy={false} /></dd></div></dl>}
            </div>
          </div>)}
        </aside>}
      </div>
    </div>
    {menu && menuEntry && <WorkspaceEntryMenu target={menu} mobile={!isDesktop} account={ownerId}
      favorite={favorites.isSuccess ? Boolean(menuFavorite) : undefined} busy={favorite.isPending}
      canPreview={quickLookEntries.includes(menuEntry)} organizer={organizerLink(menuEntry.path)} returnState={returnState} savePosition={savePosition}
      onClose={() => setMenu(undefined)} onOpen={() => openDirectory(menuEntry.path)} onInspect={() => inspect(menuEntry, menu.trigger)}
      onPreview={() => openQuickLook(menuEntry)} onChoose={() => multi.change([menuEntry], true)}
      onFavorite={() => favorite.mutate({ path: menuEntry.path, existing: menuFavorite, origin: menu.trigger.getBoundingClientRect() })}
      onWorkflow={() => { savePosition(); setWorkflowDirectory(menuEntry.path); }} />}
    {locationsOpen && <ConsoleSheet open onClose={() => setLocationsOpen(false)} title="文件工具与位置"
      className="nfc-file-workspace-sheet">{locations}</ConsoleSheet>}
    {inspection && !isDesktop &&
      <ConsoleSheet open={showInspectionSheet} onClose={() => setInspectSheet(null)} title={directoryInspection ? '目录详情' : '文件详情'}
        className="nfc-file-workspace-sheet" titleAside={extraActions} mobileDetents
        mobileBackdrop={isMobile && current && selection && !directoryInspection &&
          <FileDetailBackdrop directory={current} entries={entries} selection={selection} workspace={workspaceArea} />}
        footer={inspectionActions && <div className="nfc-file-workspace-detail-actions">{inspectionActions}</div>}
        returnFocusFallback={() => selectedEntry.current ?? headingRef.current}>
        {inspection}
      </ConsoleSheet>}
    <WorkspaceQuickLook entries={pickedOnly ? pickedEntries : quickLookEntries} path={quickLookPath}
      pickedOnly={pickedOnly} pickedCount={pickedEntries.length} onScope={changeLookScope}
      onSelect={entry => showViewer(entry, pickedOnly)}
      pickedFiles={multi.files} onTogglePick={toggleQuickLookPick}
      onClose={() => setQuickLook(null)} restoreFocus={restoreQuickLookFocus} />
    <WorkflowQuickRunSheet open={workflowDirectory !== undefined} directory={workflowDirectory}
      onClose={() => {
        setWorkflowDirectory(undefined);
        if (ownerId !== null) void queryClient.invalidateQueries({ queryKey: directoryRecentTaskKey(String(ownerId)) });
      }} />
  </section>;
}
