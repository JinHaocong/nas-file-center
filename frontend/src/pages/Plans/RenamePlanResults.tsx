import { Fragment, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { DataPanel } from '../../components/ui/DataPanel';
import { ResponsiveDataView } from '../../components/ui/ResponsiveDataView';
import { StatusBadge } from '../../components/ui/StatusBadge';

import { getStructuredApiError } from '../../api/errors';
import { renamePlanResultsApi, type RenameRecheckItem, type RenameResultFilter, type RenameResultItem } from '../../api/renamePlanResults';

const ATTENTION = new Set(['failed', 'skipped', 'stale']);
const OCCUPIED = new Set(['target already exists', 'target_exists', '目标文件已存在']);
const SELECTION_LIMIT = 200;
const ROW_FEEDBACK_MS = 2300;

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** Show concise names in a single directory and keep differing paths distinguishable. */
function displayPath(path: string, scope: string | null): string {
  const prefix = scope?.endsWith('/') ? scope : scope ? scope + '/' : '';
  return prefix && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Preserve the encoded path and open the file workspace at the verified entry. */
function occupiedUrl(path: string): string {
  return '/dashboard?' + new URLSearchParams({
    directory: path.slice(0, path.lastIndexOf('/')) || '/', search: basename(path), selected: path,
  });
}

/** Only transition from an observed non-completed state to a completed state once. */
function useRecentlyRenamed(items?: readonly RenameResultItem[]) {
  const observed = useRef(new Map<string, string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [recent, setRecent] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    if (!items) return;
    const changed = items.filter(item => {
      const previous = observed.current.get(item.id);
      observed.current.set(item.id, item.state);
      return previous !== undefined && previous !== 'completed' && item.state === 'completed';
    });
    if (changed.length === 0) return;
    setRecent(previous => new Set([...previous, ...changed.map(item => item.id)]));
    for (const item of changed) {
      clearTimeout(timers.current.get(item.id));
      const timer = setTimeout(() => {
        timers.current.delete(item.id);
        setRecent(previous => {
          const next = new Set(previous);
          next.delete(item.id);
          return next;
        });
      }, ROW_FEEDBACK_MS);
      timers.current.set(item.id, timer);
    }
  }, [items]);
  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);
  return recent;
}

function RenameRowDetails({ item, checked }: { item: RenameResultItem; checked?: RenameRecheckItem }) {
  const occupied = checked ? checked.occupied_path : item.occupied_path;
  const reason = item.reason && OCCUPIED.has(item.reason) ? '目标文件名已被占用' : item.reason;
  if (!ATTENTION.has(item.state) && !checked) {
    return <div className="nfc-rename-row-paths">
      <div><span>原路径</span><CodePath value={item.source} /></div>
      <div><span>目标路径</span><CodePath value={item.target} /></div>
    </div>;
  }
  return <div className="nfc-rename-row-detail">
    <ConsoleIcon name="info" size={17} />
    <div className="nfc-rename-row-reason">
      <strong>{reason || '此项尚未完成'}</strong>
      {item.target && <small>原计划目标 <code title={item.target}>{basename(item.target)}</code></small>}
      {checked && <small className="nfc-rename-row-recheck" data-ready={checked.status === 'ready' || undefined}>
        重新预览 · {checked.reason || '当前未发现目标占用'}
      </small>}
    </div>
    {occupied && <Link className="nfc-console-button nfc-console-button-secondary nfc-console-button-sm"
      to={occupiedUrl(occupied)}><ConsoleIcon name="arrow-right" size={15} />查看占用文件</Link>}
  </div>;
}

/** Read and recheck execution outcomes without changing the original plan ledger. */
export function RenamePlanResults({ planId, running, refreshKey }: {
  planId: string; running: boolean; refreshKey: number;
}) {
  const [filter, setFilter] = useState<RenameResultFilter>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [checked, setChecked] = useState<Record<string, RenameRecheckItem>>({});
  const initialIssue = useRef(false);
  const rechecking = useRef(false);
  const execution = useRef<{ taskId: string | null; running: boolean }>();
  const reviewGeneration = useRef(0);
  const query = useQuery({
    queryKey: ['renamePlanResults', planId, page, pageSize, filter],
    queryFn: () => renamePlanResultsApi.read(planId, page, pageSize, filter),
    placeholderData: previous => previous,
    refetchInterval: running ? 1500 : false,
  });
  const { data, refetch } = query;
  const items = data?.items;
  const recent = useRecentlyRenamed(query.isPlaceholderData ? undefined : items);
  const recheck = useMutation({ mutationFn: (ids: string[]) => renamePlanResultsApi.recheck(planId, ids) });
  const resetReview = recheck.reset;
  const taskId = data?.task_id;
  const loadingPage = query.isPlaceholderData;

  useEffect(() => {
    void refetch({ cancelRefetch: false });
  }, [refetch, refreshKey]);

  useEffect(() => {
    if (taskId === undefined || loadingPage) return;
    const previous = execution.current;
    execution.current = { taskId, running };
    if (!previous || (previous.taskId === taskId && (!running || previous.running))) return;
    // A new execution invalidates read-only checks from the previous attempt.
    reviewGeneration.current++;
    initialIssue.current = false;
    resetReview();
    setChecked({});
    setSelected(new Set());
    setExpanded(new Set());
  }, [taskId, running, loadingPage, resetReview]);

  useEffect(() => {
    if (!items || loadingPage || running) return;
    const first = !initialIssue.current && items.find(item => ATTENTION.has(item.state));
    if (first) {
      initialIssue.current = true;
      setSelected(previous => new Set([...previous, first.id]));
      setExpanded(previous => new Set([...previous, first.id]));
    }
    const settled = items.filter(item => !ATTENTION.has(item.state));
    setSelected(previous => settled.some(item => previous.has(item.id))
      ? new Set([...previous].filter(id => !settled.some(item => item.id === id))) : previous);
  }, [items, loadingPage, running, taskId]);

  /** Send one read-only request for the selection at the moment the button is pressed. */
  async function recheckSelected() {
    if (running || selected.size === 0 || rechecking.current) return;
    rechecking.current = true;
    const generation = reviewGeneration.current;
    try {
      const { items: previews } = await recheck.mutateAsync([...selected]);
      if (reviewGeneration.current !== generation) return;
      setChecked(previous => ({ ...previous, ...Object.fromEntries(previews.map(item => [item.id, item])) }));
      setExpanded(previous => new Set([...previous, ...previews.map(item => item.id)]));
    } catch {
      // The panel's mutation state keeps the error next to the selection.
    } finally {
      rechecking.current = false;
    }
  }

  /** Keep selected rows when switching between the full and failed lists. */
  function changeFilter(next: RenameResultFilter) {
    if (filter === next) return;
    setPage(1);
    setFilter(next);
  }

  /** Page-wide selection affects failed rows on this page only. */
  function changeSelection(ids: string[], next: boolean) {
    setSelected(previous => {
      const values = new Set(previous);
      for (const id of ids) {
        if (!next) values.delete(id);
        else if (values.size < SELECTION_LIMIT) values.add(id);
      }
      return values;
    });
  }

  function toggleDetails(id: string) {
    setExpanded(previous => {
      const values = new Set(previous);
      if (values.has(id)) values.delete(id);
      else values.add(id);
      return values;
    });
  }

  const eligible = items?.filter(item => ATTENTION.has(item.state)).map(item => item.id) ?? [];
  const allSelected = eligible.length > 0 && eligible.every(id => selected.has(id));
  const disabled = running || query.isPlaceholderData || recheck.isPending;
  const summary = data?.summary;
  const needsAttention = summary ? summary.failed + summary.skipped + summary.stale : 0;
  const filterLabel = summary?.skipped || summary?.stale ? '仅看待处理' : '仅看失败';
  const allCount = summary ? summary.completed + needsAttention + summary.pending : 0;
  const scope = data?.scope ?? null;

  function selection(item: RenameResultItem) {
    return ATTENTION.has(item.state) && <input type="checkbox" aria-label={`选择 ${basename(item.source)}`}
      checked={selected.has(item.id)} disabled={disabled || (selected.size >= SELECTION_LIMIT && !selected.has(item.id))}
      onChange={event => changeSelection([item.id], event.currentTarget.checked)} />;
  }

  function detailsButton(item: RenameResultItem) {
    const open = expanded.has(item.id);
    return <ConsoleButton size="sm" variant="ghost" aria-label={`${open ? '收起' : '查看'} ${basename(item.source)} 的结果明细`}
      aria-expanded={open} title={open ? '收起结果明细' : '查看结果明细'} onClick={() => toggleDetails(item.id)}
      leadingIcon={<ConsoleIcon name="ellipsis" size={17} />} />;
  }

  function status(item: RenameResultItem) {
    return <StatusBadge status={item.state} label={item.state === 'completed' ? '已改名' : undefined} />;
  }

  function filename(path: string | null) {
    return path ? <code title={path}>{displayPath(path, scope)}</code> : <span>—</span>;
  }

  return <DataPanel id="plan-change-list" title="执行结果" variant="dense"
    className="nfc-rename-results nfc-panel-flush"
    description={scope ? <span className="nfc-rename-result-scope">
      <ConsoleIcon name="folder" size={15} /><code title={scope}>{scope}</code>
    </span> : undefined}
    action={summary && <div className="nfc-rename-result-counts">
      <StatusBadge status="completed" label={`成功 ${summary.completed.toLocaleString()}`} />
      {summary.failed > 0 && <StatusBadge status="failed" label={`失败 ${summary.failed.toLocaleString()}`} />}
      {summary.skipped > 0 && <StatusBadge status="skipped" label={`跳过 ${summary.skipped.toLocaleString()}`} />}
      {summary.stale > 0 && <StatusBadge status="stale" label={`已失效 ${summary.stale.toLocaleString()}`} />}
      {summary.pending > 0 && <StatusBadge status="planned" label={`未执行 ${summary.pending.toLocaleString()}`} />}
    </div>}>
    {query.isError && <div className="nfc-rename-result-message" role="alert">
      {getStructuredApiError(query.error).message || '无法读取执行结果'}
      <ConsoleButton size="sm" onClick={() => { void refetch(); }}>重试</ConsoleButton>
    </div>}
    {!data && !query.isError && <div className="nfc-rename-result-message" role="status">正在读取执行结果…</div>}
    {data && <>
      <div className="nfc-rename-result-toolbar">
        <div className="nfc-rename-result-filter" role="group" aria-label="执行结果筛选">
          <button type="button" aria-pressed={filter === 'all'} onClick={() => changeFilter('all')}>
            全部 <span>{allCount.toLocaleString()}</span>
          </button>
          <button type="button" aria-label={filterLabel} aria-pressed={filter === 'attention'}
            onClick={() => changeFilter('attention')}>{filterLabel} <span>{needsAttention.toLocaleString()}</span></button>
        </div>
        {data.task_id && <Link className="nfc-console-button nfc-console-button-secondary nfc-console-button-sm"
          aria-label="查看最近执行任务" to={'/tasks?task=' + encodeURIComponent(data.task_id)}>
          <ConsoleIcon name="activity" size={15} />查看任务
        </Link>}
      </div>
      {data.items.length === 0
        ? <ConsoleEmpty title={filter === 'attention' ? '没有待处理的重命名项' : '暂无重命名项'} />
        : <div aria-busy={query.isPlaceholderData || undefined}>
          <ResponsiveDataView desktop={<div className="nfc-rename-result-scroll">
            <table className="nfc-rename-result-table" aria-label="重命名执行结果">
              <thead><tr>
                <th scope="col">
                  <input type="checkbox" aria-label="选择本页待处理项" disabled={disabled || eligible.length === 0}
                    checked={allSelected} ref={element => { if (element) element.indeterminate = !allSelected && eligible.some(id => selected.has(id)); }}
                    onChange={event => changeSelection(eligible, event.currentTarget.checked)} />
                </th>
                <th scope="col">原文件名</th><th scope="col">目标文件名</th><th scope="col">状态</th><th scope="col">操作</th>
              </tr></thead>
              <tbody>{data.items.map(item => <Fragment key={item.id}>
                <tr data-attention={ATTENTION.has(item.state) || undefined} data-selected={selected.has(item.id) || undefined}
                  data-just-renamed={recent.has(item.id) || undefined}>
                  <td>{selection(item)}</td>
                  <td><span className="nfc-rename-result-source"><ConsoleIcon name="file-text" size={15} />{filename(item.source)}</span></td>
                  <td><span className="nfc-rename-result-target"><ConsoleIcon name="arrow-right" size={15} />{filename(item.target)}</span></td>
                  <td>{status(item)}</td>
                  <td>{detailsButton(item)}</td>
                </tr>
                {expanded.has(item.id) && <tr className="nfc-rename-result-expansion" data-attention={ATTENTION.has(item.state) || undefined}
                  data-selected={selected.has(item.id) || undefined}>
                  <td colSpan={5}><RenameRowDetails item={item} checked={ATTENTION.has(item.state) ? checked[item.id] : undefined} /></td>
                </tr>}
              </Fragment>)}</tbody>
            </table>
          </div>} mobile={<ul className="nfc-rename-result-mobile" aria-label="重命名执行结果">
            {data.items.map(item => <li key={item.id} data-attention={ATTENTION.has(item.state) || undefined}
              data-selected={selected.has(item.id) || undefined} data-just-renamed={recent.has(item.id) || undefined}>
              <div className="nfc-rename-result-mobile-heading">{selection(item)}{status(item)}{detailsButton(item)}</div>
              <div className="nfc-rename-result-source"><ConsoleIcon name="file-text" size={15} />{filename(item.source)}</div>
              <div className="nfc-rename-result-target"><ConsoleIcon name="arrow-right" size={15} />{filename(item.target)}</div>
              {expanded.has(item.id) && <RenameRowDetails item={item} checked={ATTENTION.has(item.state) ? checked[item.id] : undefined} />}
            </li>)}
          </ul>} />
        </div>}
      {data.total > pageSize && <ConsolePagination page={page} pageSize={pageSize} total={data.total} pageSizes={[20, 50, 100, 200]}
        onChange={(next, size) => { setPage(next); setPageSize(size); }} />}
      {recheck.isError && <p className="nfc-rename-result-message" role="alert">{getStructuredApiError(recheck.error).message || '无法重新预览'}</p>}
      {recheck.data && <p className="nfc-rename-result-message" role="status">
        已重新预览 {recheck.data.items.length} 项 · {recheck.data.items.filter(item => item.status === 'ready').length} 项未发现目标占用
      </p>}
      {(needsAttention > 0 || selected.size > 0) && <footer className="nfc-rename-result-footer">
        <div><StatusBadge status={selected.size > 0 ? 'partial' : 'planned'} label={`已选 ${selected.size.toLocaleString()} 项`} />
          {selected.size > 0 && <ConsoleButton size="sm" variant="ghost" onClick={() => setSelected(new Set())}
            disabled={recheck.isPending}>清除选择</ConsoleButton>}</div>
        <ConsoleButton variant="primary" size="sm" leadingIcon={<ConsoleIcon name="search" size={16} />}
          disabled={disabled || selected.size === 0} loading={recheck.isPending}
          onClick={() => { void recheckSelected(); }}>重新预览所选</ConsoleButton>
      </footer>}
    </>}
  </DataPanel>;
}
