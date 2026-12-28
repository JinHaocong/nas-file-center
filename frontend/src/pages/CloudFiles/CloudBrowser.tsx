import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, Clock3 } from 'lucide-react';

import { DirectoryPickerModal } from '../../components/DirectoryPicker';
import { isWithinDirectoryRoots } from '../../components/DirectoryPicker/selection_model';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleCheckbox } from '../../components/ui/ConsoleCheckbox';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsoleSelect } from '../../components/ui/ConsoleSelect';
import { CloudCopyProjection, cloudDirectoryQuery, type PikBrowserAccess } from './CloudCopyProjection';
import { CloudCopyNotice } from './CloudCopyNotice';

import { cloudFilesApi, type CloudCopySubmission, type CloudEntry, type CloudFileProvider, type CloudTransfer } from '../../api/cloudFiles';
import type { PikParallel } from '../../api/pikpak';
import { getStructuredApiError } from '../../api/errors';

import { useResponsive } from '../../hooks/useResponsive';
import { cloudChildPath, cloudSubmissionRejected, describeCloudFile, displayBytes, providerLabel, isPikWaiting } from './presentation';
import { entryTransfers } from './parallelPresentation';

function EntryActivity({ task, fallback = '' }: { task?: CloudTransfer; fallback?: string }) {
  if (!task) return <>{fallback}</>;
  if (isPikWaiting(task)) return <span className="pc-tag"><Clock3 size={12}/>排队中</span>;
  if (task.status === 'running' || task.status === 'queued') {
    return <span className="pc-tag on"><i/>{task.status === 'running' ? '下载中' : '准备中'}</span>;
  }
  if (task.status === 'completed') return <span className="pc-tag"><Check size={13}/>已完成</span>;
  if (task.status === 'failed') return <span className="pc-tag nfc-cloud-files-error">复制失败</span>;
  return <>{fallback}</>;
}

const selectionLimit = 30;
const pageSize = 60;
const sortNames = new Intl.Collator('zh-CN', { numeric: true });

/** Show the directory affordance separately from the file type. */
function CloudEntryIcon({ icon }: { icon: ReturnType<typeof describeCloudFile>['icon'] }) {
  return <span className="nfc-cloud-entry-icon" data-kind={icon === 'folder' ? 'directory' : undefined}>
    <ConsoleIcon name={icon} size={14} />
  </span>;
}

interface Props {
  provider: CloudFileProvider;
  name: string;
  localRoot: string;
  pik?: PikBrowserAccess;
  parallel?: PikParallel;
  transfers?: CloudTransfer[];
  writable: boolean;
  sourceTabs: ReactNode;
  transferToggle: ReactNode;
  receiptNotice: ReactNode;
  onSubmitted: (receipt: CloudCopySubmission, destination: string, projectedDestination?: string) => void;
  onSubmitStart: () => void;
  onSubmitFinish: () => void;
  onViewTransfers: () => void;
}

/** Browse one provider and submit the visible selection to an allowed NAS directory. */
export function CloudBrowser({ provider, name, localRoot, pik, parallel, transfers, writable, sourceTabs, transferToggle, receiptNotice,
  onSubmitted, onSubmitStart, onSubmitFinish, onViewTransfers }: Props) {
  const { isMobile } = useResponsive();
  const [remoteChoice, setRemoteChoice] = useState('');
  const [path, setPath] = useState('');
  const statuses = useMemo(() => parallel && pik?.linkKey && transfers
    ? entryTransfers(transfers, pik.linkKey, path) : null, [parallel, pik?.linkKey, transfers, path]);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [names, setNames] = useState<string[]>([]);
  const [destination, setDestination] = useState(localRoot);
  const [previousDestination, setPreviousDestination] = useState<string>();
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyStep, setCopyStep] = useState<'review' | 'target'>('review');
  const [pickerBusy, setPickerBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; retryable: boolean } | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const locationRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const selectionFocus = useRef<HTMLInputElement | null>(null);
  const copyTrigger = useRef<HTMLButtonElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const targetButton = useRef<HTMLButtonElement>(null);
  const targetHeading = useRef<HTMLHeadingElement>(null);
  const failureAction = useRef<HTMLButtonElement>(null);
  const focusAfterRetry = useRef(false);
  const focusCopyStep = useRef(false);
  const lastReview = useRef<CloudEntry[]>([]);
  const inFlight = useRef(false);

  const remotes = useQuery({
    queryKey: ['cloud-files', 'remotes'], queryFn: cloudFilesApi.remotes,
    enabled: provider === 'rclone', staleTime: 30_000, retry: false,
  });
  const availableRemotes = remotes.data?.items;
  const remote = provider === 'rclone'
    ? remoteChoice ? availableRemotes?.find(item => item.name === remoteChoice)?.name : availableRemotes?.[0]?.name
    : undefined;
  const canBrowse = provider === 'pikpak' ? Boolean(pik?.linkKey) : provider === 'openlist' || Boolean(remote);
  const browse = useQuery({ ...cloudDirectoryQuery(provider, remote, path, pik), enabled: canBrowse });
  const entries = useMemo(() => (browse.data?.items || []).slice().sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
    return sortNames.compare(left.name, right.name);
  }), [browse.data]);
  const matched = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    return query ? entries.filter(entry => entry.name.toLocaleLowerCase().includes(query)) : entries;
  }, [entries, search]);
  const selectedEntries = useMemo(() => {
    const byName = new Map(entries.map(entry => [entry.name, entry]));
    return names.flatMap(name => {
      const entry = byName.get(name);
      return entry ? [entry] : [];
    });
  }, [names, entries]);
  const selected = useMemo(() => selectedEntries.map(entry => entry.name), [selectedEntries]);

  const start = useMutation({ mutationFn: cloudFilesApi.start, retry: false });
  const insideRoot = isWithinDirectoryRoots(destination, [localRoot]);
  const canReview = writable && canBrowse && browse.isSuccess && !browse.isFetching && !unconfirmed &&
    selected.length > 0 && selected.length <= selectionLimit;
  const canStart = canReview && insideRoot;
  const dialogBusy = start.isPending || (copyStep === 'target' && pickerBusy);
  const reviewEntries = copyOpen ? selectedEntries : lastReview.current;
  const parts = path === '' ? [] : path.split('/');
  const label = provider === 'rclone' ? '根目录' : name;
  const sourceName = provider === 'rclone' ? remote : name !== providerLabel[provider] ? name : undefined;
  const reviewSource = [providerLabel[provider], sourceName, path].filter(Boolean).join(' / ');
  const firstReviewed = reviewEntries[0];

  useLayoutEffect(() => {
    if (copyOpen) lastReview.current = selectedEntries;
    if (copyOpen && focusCopyStep.current) {
      focusCopyStep.current = false;
      (copyStep === 'target' ? targetHeading.current : targetButton.current)?.focus({ preventScroll: true });
    }
    if (!start.isPending && focusAfterRetry.current) {
      focusAfterRetry.current = false;
      if (failureAction.current) failureAction.current.focus({ preventScroll: true });
      else restoreSelectionFocus();
    }
  }, [copyOpen, copyStep, selectedEntries, start.isPending, failure]);

  /** Move keyboard focus before removing a selection action or after a copy completes. */
  function restoreSelectionFocus() {
    const checkbox = selectionFocus.current;
    if (checkbox?.isConnected && !checkbox.disabled) checkbox.focus({ preventScroll: true });
    else listRef.current?.focus({ preventScroll: true });
  }

  /** Swap steps without opening another modal or moving the file browser. */
  function showCopyStep(next: 'review' | 'target') {
    if (next === 'target') setPreviousDestination(undefined);
    focusCopyStep.current = true;
    setCopyStep(next);
  }

  /** On a short screen, bring the toolbar and first result above the sticky selection bar. */
  function resetScroll() {
    listRef.current?.scrollTo({ top: 0 });
    const browser = listRef.current?.closest('.nfc-cloud-files-browser');
    const tools = locationRef.current?.closest('.nfc-cloud-files-browser-tools');
    if (browser && tools && browser.scrollHeight > browser.clientHeight) {
      browser.scrollBy({ top: tools.getBoundingClientRect().top - browser.getBoundingClientRect().top });
    }
  }

  /** Keep filtering local to the current directory and return the viewport to its first row. */
  function filterDirectory(value: string) {
    setSearch(value);
    setPage(1);
    resetScroll();
  }

  /** Navigate with a fresh selection and retain keyboard focus on the location breadcrumb. */
  function openDirectory(next: string) {
    setPath(next);
    setSearch('');
    setPage(1);
    clearSelection();
    resetScroll();
    locationRef.current?.focus({ preventScroll: true });
  }

  /** Require a fresh selection after an unconfirmed native submission. */
  function clearSelection() {
    setNames([]);
    setFailure(null);
    setUnconfirmed(false);
  }

  /** Keep the selected paths and destination if the request failed or needs reconciliation. */
  async function submit() {
    if (!canStart || inFlight.current) return;
    inFlight.current = true;
    onSubmitStart();
    try {
      const receipt = await start.mutateAsync({ provider, remote, path, names: selected, destination,
        connection_id: provider === 'pikpak' ? pik?.linkKey : undefined });
      setCopyOpen(false);
      if ('id' in receipt && receipt.error) {
        setFailure(null);
        setUnconfirmed(true);
      } else {
        clearSelection();
      }
      const singleFolder = selectedEntries.length === 1 && selectedEntries[0].kind === 'directory' ? selectedEntries[0] : undefined;
      onSubmitted(receipt, destination, singleFolder && cloudChildPath(destination, singleFolder.name));
    } catch (error) {
      const response = getStructuredApiError(error);
      if (response.code === 'PIKPAK_REVOKED') pik?.refresh();
      const retryable = cloudSubmissionRejected(response);
      setCopyOpen(false);
      setUnconfirmed(!retryable);
      setFailure({ message: response.message, retryable });
    } finally {
      inFlight.current = false;
      focusAfterRetry.current = !copyOpen;
      onSubmitFinish();
    }
  }

  return (
    <Dialog.Root open={copyOpen} onOpenChange={open => {
      if (dialogBusy) return;
      if (open) {
        focusCopyStep.current = false;
        setPreviousDestination(undefined);
        setCopyStep('review');
      }
      setCopyOpen(open);
    }}>
      <section id="nfc-cloud-files-browser" className="nfc-cloud-files-browser" aria-label="云端目录">
        <div className="nfc-cloud-provider-switch">
          {sourceTabs}
          <div className="nfc-cloud-source-actions">
            {provider === 'rclone' && <div className="nfc-cloud-files-remote">
              {remotes.isPending && <span className="nfc-cloud-files-muted" role="status">正在读取远程存储…</span>}
              {remotes.isError && <div className="nfc-cloud-files-failure" role="alert">
                <span>无法读取远程存储。</span>
                <ConsoleButton size="sm" onClick={() => { void remotes.refetch(); }}>重试</ConsoleButton>
              </div>}
              {remotes.isSuccess && (availableRemotes?.length ? <>
                <ConsoleIcon name="cloud" size={15} />
                <ConsoleSelect id="nfc-cloud-files-remote" label="远程存储" value={remote || ''}
                  disabled={start.isPending}
                  options={[
                    ...(!remote ? [{ label: '请选择远程存储', value: '', disabled: true }] : []),
                    ...availableRemotes.map(item => ({ label: item.name, value: item.name })),
                  ]}
                  onChange={value => { setRemoteChoice(value); openDirectory(''); }} />
              </> : <span className="nfc-cloud-files-muted">没有可用的远程存储</span>)}
            </div>}
            {transferToggle}
          </div>
        </div>
        {receiptNotice}
        {failure && <CloudCopyNotice tone={failure.retryable ? 'error' : 'warning'}
          title={failure.retryable ? '复制未提交' : '提交结果待确认'}
          action={failure.retryable ? <ConsoleButton ref={failureAction} size="sm" loading={start.isPending}
            disabled={!canStart} leadingIcon={<ConsoleIcon name="refresh" size={15} />}
            onClick={() => { void submit(); }}>重试复制</ConsoleButton>
            : <ConsoleButton ref={failureAction} size="sm" onClick={onViewTransfers}
              leadingIcon={<ConsoleIcon name="activity" size={15} />}>查看传输</ConsoleButton>}>
          <span>{failure.retryable ? failure.message + ' 已保留所选项目与 NAS 目标。'
            : '已保留所选项目与 NAS 目标。请先核对原生传输，确认后可清除选择再提交。'}</span>
        </CloudCopyNotice>}
        {canBrowse && <>
          <div className="nfc-cloud-files-browser-tools">
            <div className="nfc-cloud-files-toolbar">
              <nav ref={locationRef} tabIndex={-1} className="nfc-cloud-files-crumb"
                aria-label="当前云端位置">
                {path ? <button type="button" disabled={start.isPending} onClick={() => openDirectory('')}>
                  <ConsoleIcon name="cloud" size={16} /><span>{label}</span>
                </button> : <strong aria-current="location"><ConsoleIcon name="cloud" size={16} /><span>{label}</span></strong>}
                {parts.map((part, i) => {
                  const crumbPath = parts.slice(0, i + 1).join('/');
                  return <Fragment key={crumbPath}>
                    <ConsoleIcon name="chevron-right" size={14} />
                    {i === parts.length - 1 ? <strong aria-current="location">{part}</strong> :
                      <button type="button" disabled={start.isPending}
                        onClick={() => openDirectory(crumbPath)}>{part}</button>}
                  </Fragment>;
                })}
              </nav>
              <div className="nfc-cloud-files-tools-actions">
                <label className="nfc-cloud-files-search">
                  <ConsoleIcon name="search" size={16} />
                  <input type="search" aria-label="筛选当前云端目录" value={search}
                    placeholder={isMobile && provider === 'pikpak' ? '筛选' : '筛选目录'} onChange={event => filterDirectory(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Escape' && search) {
                        event.preventDefault();
                        filterDirectory('');
                      }
                    }} />
                </label>
                <ConsoleButton variant="ghost" size="sm" leadingIcon={<ConsoleIcon name="refresh" size={16} />}
                  aria-label="刷新目录" disabled={browse.isFetching || start.isPending}
                  loading={browse.isRefetching}
                  onClick={() => { void browse.refetch(); }} />
              </div>
            </div>
          </div>
          <div ref={listRef} className="nfc-cloud-files-list-area" role="region" aria-label="云端文件列表" tabIndex={0}
            aria-busy={browse.isFetching || undefined}>
            <div className="nfc-cloud-files-columns" aria-hidden="true">
              <span>名称</span>{statuses && <span className="pc-state-column">传输状态</span>}
              <span className="nfc-cloud-file-type">类型</span><span>{statuses && <span className="pc-narrow-label">状态 / </span>}大小</span>
            </div>
            {browse.isPending && <p role="status" className="nfc-cloud-files-muted">正在读取目录…</p>}
            {browse.isError && <div className="nfc-cloud-files-failure" role="alert">
              <span>{getStructuredApiError(browse.error).message || '无法读取此目录。'}</span>
              <ConsoleButton size="sm" onClick={() => { void browse.refetch(); }}>重试</ConsoleButton>
            </div>}
            {browse.isSuccess && (matched.length === 0 ? (
              <ConsoleEmpty title={search ? '没有匹配的项目' : '此目录为空'} />
            ) : <>
              <ul className="nfc-cloud-files-entries" aria-label="目录中的文件和文件夹">
                {matched.slice(0, page * pageSize).map(entry => {
                  const checked = selected.includes(entry.name);
                  const { icon, label: type } = describeCloudFile(entry.name, entry.kind === 'directory');
                  return <li key={entry.name} className={checked ? 'is-selected' : undefined}>
                    <label className="nfc-cloud-selection-hit">
                      <ConsoleCheckbox checked={checked} aria-label={'选择 ' + entry.name}
                        disabled={!writable || start.isPending || (!checked && selected.length >= selectionLimit)}
                        onFocus={event => { selectionFocus.current = event.currentTarget; }}
                        onCheckedChange={checked => {
                          if (!unconfirmed) setFailure(null);
                          setNames(previous => checked
                            ? selected.length >= selectionLimit ? previous : [...new Set([...previous, entry.name])]
                            : previous.filter(name => name !== entry.name));
                        }} />
                    </label>
                    {entry.kind === 'directory' ? (
                      <button className="nfc-cloud-file-name" type="button" disabled={start.isPending}
                        onClick={() => openDirectory(parts.concat(entry.name).join('/'))}>
                        <CloudEntryIcon icon={icon} /><span>{entry.name}</span>
                        <ConsoleIcon name="chevron-right" size={14} className="nfc-cloud-file-chevron" />
                      </button>
                    ) : <span className="nfc-cloud-file-name">
                      <CloudEntryIcon icon={icon} /><span>{entry.name}</span>
                    </span>}
                    {statuses && <small className="pc-state-column"><EntryActivity task={statuses.get(entry.name)}/></small>}
                    <small className="nfc-cloud-file-type">{type}</small>
                    <small className="nfc-cloud-file-size">{statuses && entry.kind === 'directory'
                      ? <><span className="pc-wide-label">—</span>
                        <span className="pc-narrow-label"><EntryActivity task={statuses.get(entry.name)} fallback="—"/></span></>
                      : entry.kind === 'directory' ? '—' : displayBytes(entry.size)}</small>
                  </li>;
                })}
              </ul>
              {matched.length > page * pageSize && <ConsoleButton size="sm" variant="ghost"
                className="nfc-cloud-files-more" onClick={() => setPage(value => value + 1)}>
                显示更多（{page * pageSize} / {matched.length}）
              </ConsoleButton>}
            </>)}
          </div>
          {selected.length > 0 ? <footer className="nfc-cloud-files-destination nfc-cloud-selection-actions"
            data-retry={failure?.retryable || undefined}>
            <div className="nfc-cloud-files-submit">
              <div className="nfc-cloud-selection-status">
                <small className="nfc-cloud-files-muted" role="status">
                  已选 {selected.length} 项{selected.length === selectionLimit && '（单次上限）'}
                  {failure && <span className="nfc-cloud-destination-caption"> · 目标 {destination}</span>}
                </small>
                <ConsoleButton size="sm" variant="ghost" disabled={start.isPending}
                  onClick={() => {
                    clearSelection();
                    restoreSelectionFocus();
                  }}>清除选择</ConsoleButton>
              </div>
              <Dialog.Trigger asChild>
                <ConsoleButton ref={copyTrigger} variant={failure?.retryable ? 'ghost' : 'primary'}
                  disabled={!canReview || start.isPending} leadingIcon={<ConsoleIcon name="arrow-down" size={17} />}>
                  {failure?.retryable ? '调整复制选项' : '复制到 NAS'}
                </ConsoleButton>
              </Dialog.Trigger>
            </div>
          </footer> : <footer className="nfc-cloud-files-destination nfc-cloud-idle-footer">
            <small className="nfc-cloud-files-muted" role="status">
              {!writable ? '只读模式' : (search ? matched.length + ' 项匹配' : entries.length + ' 项')}
            </small>
            {unconfirmed && <ConsoleButton size="sm" variant="ghost" onClick={clearSelection}>清除选择</ConsoleButton>}
          </footer>}
        </>}
        <Dialog.Portal>
          <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-cloud-copy-overlay" />
          <Dialog.Content className="nfc-v2-dialog nfc-cloud-copy-dialog" data-copy-step={copyStep}
            aria-busy={dialogBusy || undefined}
            onOpenAutoFocus={event => {
              if (provider !== 'pikpak' || !reviewHeading.current) return;
              event.preventDefault();
              reviewHeading.current.focus({ preventScroll: true });
            }}
            onEscapeKeyDown={event => {
              if (dialogBusy || copyStep === 'target') event.preventDefault();
              if (!dialogBusy && copyStep === 'target') showCopyStep('review');
            }}
            onCloseAutoFocus={event => {
              if (failureAction.current && !failureAction.current.disabled) {
                event.preventDefault();
                failureAction.current.focus({ preventScroll: true });
                return;
              }
              if (copyTrigger.current?.isConnected && !copyTrigger.current.disabled) return;
              event.preventDefault();
              restoreSelectionFocus();
            }}
            onPointerDownOutside={event => event.preventDefault()}>
            <header className="nfc-cloud-copy-header">
              <div className="nfc-cloud-copy-title">
                <span aria-hidden="true"><ConsoleIcon name="arrow-down" size={19} /></span>
                <div>
                  <Dialog.Title ref={reviewHeading} tabIndex={-1}>复制到 NAS</Dialog.Title>
                  <Dialog.Description>{reviewSource}</Dialog.Description>
                </div>
              </div>
              <Dialog.Close asChild>
                <button type="button" className="nfc-v2-dialog-close" aria-label="关闭复制窗口" disabled={dialogBusy}>
                  <ConsoleIcon name="x" size={19} />
                </button>
              </Dialog.Close>
            </header>
            {copyStep === 'target' && <>
              <h3 className="nfc-cloud-copy-step-title" ref={targetHeading} tabIndex={-1}>选择 NAS 目录</h3>
              <DirectoryPickerModal open={copyOpen} inline={{ rootPath: localRoot, onBusyChange: setPickerBusy }}
                initialPath={insideRoot ? destination : localRoot} selectedValues={destination}
                onConfirm={value => {
                  if (typeof value !== 'string') return;
                  if (destination !== value) {
                    setPreviousDestination(destination);
                    setFailure(null);
                  }
                  setDestination(value);
                }}
                onCancel={() => showCopyStep('review')} />
            </>}
            <div className="nfc-cloud-copy-content" hidden={copyStep !== 'review'} role="region" aria-label="复制确认内容" tabIndex={0}>
              <div className="nfc-cloud-copy-origin"><span><ConsoleIcon name="cloud" size={14} />复制来源</span>
                {firstReviewed && <strong title={firstReviewed.name}><ConsoleIcon name={describeCloudFile(firstReviewed.name, firstReviewed.kind === 'directory').icon} size={14} />
                  <span>{firstReviewed.name}{firstReviewed.kind === 'directory' ? '/' : ''}</span>
                  {reviewEntries.length > 1 && <small>等 {reviewEntries.length} 项</small>}</strong>}
              </div>
              {provider === 'pikpak' && <div className="pp-projection">
                <ConsoleIcon name="check" size={14} />仅下载到 NAS，云端原件保持不变。同名文件将跳过。
              </div>}
              {parallel && <div className="pc-copy-hint">{parallel.active_tasks >= parallel.tasks
                ? '已有 ' + parallel.active_tasks + ' 个任务下载中，本次复制将自动排队。'
                : '下载中的任务共享 ' + parallel.effective_files + ' 个文件名额。'}</div>}
              <section role="group" aria-label="NAS 存放位置" className="nfc-cloud-copy-location">
                <div><small>NAS 目标目录</small><code id="nfc-cloud-copy-destination">{destination}</code></div>
                <ConsoleButton ref={targetButton} size="sm" className="nfc-cloud-copy-target" disabled={start.isPending}
                  aria-label="选择目录" aria-describedby="nfc-cloud-copy-destination" leadingIcon={<ConsoleIcon name="folder-open" size={14} />}
                  onClick={() => showCopyStep('target')}>更改</ConsoleButton>
              </section>
              {destination && !insideRoot ? <p role="alert" className="nfc-cloud-files-error">请选择 {localRoot} 内的目录。</p> :
                <CloudCopyProjection key={JSON.stringify([provider, remote, path, reviewEntries.map(entry => [entry.kind, entry.name])])}
                  provider={provider} remote={remote} pik={pik} path={path} entries={reviewEntries} destination={destination}
                  enabled={copyOpen && canBrowse && copyStep === 'review'} previousDestination={previousDestination} />}
            </div>
            <footer className="nfc-cloud-copy-actions" hidden={copyStep !== 'review'}>
              <small><ConsoleIcon name="folder" size={13} />{reviewEntries.some(entry => entry.kind === 'directory') ? '保留所选目录名称' : '保留所选文件名称'}</small>
              <Dialog.Close asChild><ConsoleButton disabled={start.isPending}>取消</ConsoleButton></Dialog.Close>
              <ConsoleButton variant="primary" disabled={!canStart} loading={start.isPending}
                leadingIcon={<ConsoleIcon name="arrow-down" size={16} />}
                onClick={() => { void submit(); }}>{start.isPending ? '正在提交' : '开始复制'}</ConsoleButton>
            </footer>
          </Dialog.Content>
        </Dialog.Portal>
      </section>
    </Dialog.Root>
  );
}
