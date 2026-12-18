import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft, CheckCircle2, ChevronLeft, ChevronRight, Images, ListChecks, Play, Search, SlidersHorizontal, X,
} from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { useConsoleToast } from '../../components/ui/ConsoleToast';
import { ReviewThumbnail } from '../../components/ui/MediaThumbnail';
import {
  mediaDedupeApi, type Entry, type Group, type Results, type ResultsQuery, type Review,
  type ScanJob, type Tab,
} from '../../api/mediaDedupe';
import { useAuth } from '../../contexts/AuthContext';
import { useResponsive } from '../../hooks/useResponsive';
import { Compare } from './Compare';
import { LoadError, MediaDialog } from './MediaDialog';
import { PlanDialog, useCurrentPlan } from './PlanDialog';
import { SingleVideo } from './VideoPreview';
import {
  decisions, destinations, entryLabel, initialChoice, levels, mediaBytes, validChoice, type Choice,
} from './reviewModel';
import { useCommand } from './useCommand';

const tabs = [['check', '待复核'], ['new', '新资源'], ['later', '已忽略'], ['record', '已复核']] as const;
const kinds = [['all', '全部'], ['image', '图片'], ['video', '视频'], ['live', '实况照片']] as const;
const initialQuery: ResultsQuery = { tab: 'check', kind: 'all', level: 'all', search: '', page: 1, page_size: 50 };

function severity(group: Group) {
  if (group.level === 'exact') return 'same';
  if (group.level === 'high') return 'similar';
  return group.level === 'upgrade' ? 'upgrade' : 'manual';
}

function groupLabel(group: Group) {
  return group.level === 'new' ? '新资源' : levels[group.level];
}

function top() {
  document.querySelector('#main-content')?.scrollTo({ top: 0 });
}

function Pages({ rows, onChange }: { rows?: Results; onChange: (page: number) => void }) {
  if (!rows || rows.total <= rows.page_size) return null;
  const pages = Math.ceil(rows.total / rows.page_size);
  return <nav className="md-next md-pages" aria-label="列表分页">
    <button aria-label="上一页" disabled={rows.page <= 1} onClick={() => onChange(rows.page - 1)}>
      <ChevronLeft size={17} />
    </button>
    <span>第 {rows.page} / {pages} 页</span>
    <button aria-label="下一页" disabled={rows.page >= pages} onClick={() => onChange(rows.page + 1)}>
      <ChevronRight size={17} />
    </button>
  </nav>;
}

function FreshFiles({ items }: { items: Group[] }) {
  const [preview, setPreview] = useState<Entry>();
  return <section className="md-fresh">
    <h2>已有库中未匹配到的文件</h2>
    <div className="md-fresh-items">
      {items.map(group => {
        const file = group.versions[0];
        return file && <button key={file.id} onClick={() => setPreview(file)}>
          <ReviewThumbnail url={file.thumbnail_url} />
          <strong>{entryLabel(file)}</strong><small>{file.detail} · {mediaBytes(file.size)}</small>
          <span>{file.folder}</span>
        </button>;
      })}
    </div>
    {!items.length && <div className="md-empty">没有未匹配的文件</div>}
    <MediaDialog open={Boolean(preview)} title="新资源详情" onClose={() => setPreview(undefined)}>
      {preview && <div className="md-modal-body md-new-preview">
        {items.some(group => group.kind === 'video' && group.versions[0]?.id === preview.id)
          ? <SingleVideo url={preview.preview_url} entry={preview} />
          : <img alt={preview.name} src={preview.preview_url} />}
        {preview.motion_url && <SingleVideo url={preview.motion_url} entry={preview} />}
        <strong>{entryLabel(preview)}</strong>
        <small>{preview.folder} · {preview.detail} · {mediaBytes(preview.size)}</small>
      </div>}
    </MediaDialog>
  </section>;
}

function Resolved({ group, busy, reopen, openPlan }: {
  group: Group;
  busy: boolean;
  reopen: () => void;
  openPlan: () => void;
}) {
  const decision = group.decision;
  if (!decision) return <div className="md-empty" role="alert">复核记录已更新，请刷新列表。</div>;
  const done = decision.type === 'done';
  const partial = done && Boolean(decision.unconfirmed_ids?.length);
  const planned = decision.type === 'plan';
  return <div className="md-resolved">
    <div className="md-resolution-title"><CheckCircle2 size={22} />
      <div><h3>{partial ? '部分已回收' : decisions[decision.type]}</h3>
        <p>{partial ? '其余选中版本尚未确认回收，请先核对任务回执和文件去向。'
          : decision.type === 'ignore' ? '文件更新后会重新比较，也可以手动恢复复核。'
          : planned ? '执行前仍可更改保留选择。' : '已记录本次决定。'}</p></div>
    </div>
    {group.versions.map(entry => <div className="md-log-line" key={entry.id}>
      <div><b>{entryLabel(entry)}</b><small>{entry.folder}</small></div>
      <span>{decision.unconfirmed_ids?.includes(entry.id) ? '待核对' :
        (planned || done) && decision.selected_ids.includes(entry.id) ? done ? '已回收' : '待回收' : '保留'}</span>
    </div>)}
    <div className="md-dialog-foot">
      {!done && <ConsoleButton disabled={busy} onClick={reopen}>重新复核</ConsoleButton>}
      {planned && <ConsoleButton variant="primary" onClick={openPlan}>查看计划</ConsoleButton>}
      {done && decision.destination && <span>本次去向 · {destinations[decision.destination]}</span>}
    </div>
  </div>;
}

export function ResultsWorkspace({ scan, onRescan }: { scan: ScanJob; onRescan?: () => void }) {
  const { user } = useAuth();
  const { isMobile } = useResponsive();
  const toast = useConsoleToast();
  const client = useQueryClient();
  const command = useCommand();
  const [query, setQuery] = useState(initialQuery);
  const [search, setSearch] = useState('');
  const [current, setCurrent] = useState({ id: '', index: 0 });
  const [detail, setDetail] = useState(false);
  const [showPlan, setShowPlan] = useState(false);
  const choices = useRef(new Map<string, Choice>());
  const activeRow = useRef<HTMLButtonElement>(null);
  const key = ['mediaDedupe', user?.id, 'results', scan.id];
  const results = useQuery({ queryKey: [...key, query], queryFn: () => mediaDedupeApi.results(scan.id, query) });
  const rows = results.data;
  const items = rows?.items ?? [];
  const group = items.find(row => row.id === current.id) ?? items[Math.min(current.index, items.length - 1)];
  const index = items.indexOf(group);
  const position = (query.page - 1) * query.page_size + index;
  const { tab, kind, level } = query;
  const plan = useCurrentPlan(scan.id, showPlan);
  const executing = plan.data?.status === 'running' || plan.data?.status === 'queued';
  const locked = command.busy || results.isFetching || results.isError || executing || plan.data?.status === 'uncertain';
  const filtered = kind !== 'all' || level !== 'all' || query.search !== '';
  const count = rows?.plan_count ?? 0;

  useEffect(() => {
    if (search.trim() === query.search) return;
    const timer = window.setTimeout(() => {
      setQuery(previous => ({ ...previous, search: search.trim(), page: 1 }));
      setCurrent({ id: '', index: 0 });
    }, 230);
    return () => window.clearTimeout(timer);
  }, [search, query.search]);

  useEffect(() => {
    if (rows && !rows.items.length && query.page > 1) {
      setQuery(previous => ({ ...previous, page: Math.max(1, Math.ceil(rows.total / rows.page_size)) }));
      setCurrent({ id: '', index: 0 });
    }
  }, [query.page, rows]);

  useEffect(() => {
    // Scroll only the group list. scrollIntoView also moves Chromium's Tab
    // starting point to the row, so the first Tab skipped the skip link.
    const row = activeRow.current;
    const list = row?.parentElement;
    if (isMobile || !group || !row || !list) return;
    const rowBox = row.getBoundingClientRect();
    const listBox = list.getBoundingClientRect();
    if (rowBox.top < listBox.top) list.scrollTop -= listBox.top - rowBox.top;
    else if (rowBox.bottom > listBox.bottom) list.scrollTop += rowBox.bottom - listBox.bottom;
  }, [group?.id, isMobile]);

  function changeTab(next: Tab) {
    toast.dismiss();
    setSearch('');
    setQuery({ ...initialQuery, tab: next });
    setCurrent({ id: '', index: 0 });
    setDetail(false);
    command.reset();
    top();
  }

  function filter(changes: Partial<ResultsQuery>) {
    setQuery({ ...query, ...changes, page: 1 });
    setCurrent({ id: '', index: 0 });
    setDetail(false);
  }

  function page(next: number) {
    setQuery({ ...query, page: next });
    setCurrent({ id: '', index: 0 });
    setDetail(false);
    top();
  }

  /** Allow previous/next across page boundaries while keeping the selection identified by ID. */
  function openAt(next: number) {
    if (!rows || next < 0 || next >= rows.total) return;
    const nextPage = Math.floor(next / query.page_size) + 1;
    const nextIndex = next % query.page_size;
    setQuery({ ...query, page: nextPage });
    setCurrent({ id: nextPage === query.page ? items[nextIndex]?.id : '', index: nextIndex });
    setDetail(true);
    command.reset();
    top();
  }

  function review(target: Group, type: Review['type'], choice: Choice) {
    if (locked || (type === 'plan' && !validChoice(target, choice))) return;
    command.run(async () => {
      await mediaDedupeApi.decide(scan.id, target.id, {
        type, keep_id: choice.keep_id, selected_ids: type === 'plan' ? choice.selected_ids : [],
      });
      await Promise.all([
        client.invalidateQueries({ queryKey: key }),
        plan.refetch(),
      ]);
      if (type === 'reset') {
        setShowPlan(false);
        // A full path narrows the refreshed list to this exact version even if many names repeat.
        const term = (rows?.counts.check ?? 0) >= initialQuery.page_size ? target.versions[0].path.slice(-1024) : '';
        setSearch(term);
        setQuery({ ...initialQuery, search: term });
        setCurrent({ id: target.id, index: 0 });
        setDetail(true);
      } else {
        setCurrent({ id: '', index: Math.max(0, index) });
        if (rows?.total === 1) setDetail(false);
        toast.success(type === 'plan' ? '已加入待处理计划，可在执行前移出。' :
          type === 'ignore' ? '已忽略此组，文件变化后会重新比较。' : '已保留这一组的全部版本。');
      }
      top();
    });
  }

  function reopen(target: Group) {
    const previous = target.decision;
    const choice = previous?.type === 'plan' ? { keep_id: previous.keep_id, selected_ids: previous.selected_ids }
      : initialChoice(target);
    choices.current.set(target.id, choice);
    review(target, 'reset', choice);
  }

  const openPlan = () => { toast.dismiss(); command.reset(); setShowPlan(true); };
  const error = results.isError && <LoadError error={results.error} retry={results.refetch} />;
  const paging = <Pages rows={rows} onChange={page} />;
  const sidebar = <aside className="md-rail" aria-label="候选分组">
    <div className="md-tools">
      <div className="md-search">
        <Search size={16} />
        <input aria-label="搜索文件名" value={search} maxLength={1024} placeholder="搜索文件名"
          onChange={event => setSearch(event.target.value)} />
        {search && <button aria-label="清空搜索" onClick={() => setSearch('')}><X size={14} /></button>}
      </div>
      <label className="md-level" data-on={level !== 'all'} title={level === 'all' ? '筛选重复类型' : levels[level]}>
        <SlidersHorizontal size={16} />
        <select aria-label="筛选重复类型" value={level}
          onChange={event => filter({ level: event.target.value as ResultsQuery['level'] })}>
          <option value="all">全部类型</option>
          {Object.entries(levels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
    </div>
    {scan.kind !== 'video' && <div className="md-types">
      {kinds.filter(([value]) => !(value === 'video' && scan.kind === 'image')).map(([value, label]) =>
        <button key={value} aria-pressed={kind === value} onClick={() => filter({ kind: value })}>{label}</button>)}
    </div>}
    {level !== 'all' && <button className="md-filter-note" onClick={() => filter({ level: 'all' })}>
      {levels[level]}<X size={13} />
    </button>}
    <div className="md-items" aria-busy={results.isFetching}>
      {items.map((item, i) => <button className="md-item" data-group={item.id} key={item.id}
        ref={item === group ? activeRow : null} aria-current={item === group ? 'true' : undefined}
        onClick={() => openAt((query.page - 1) * query.page_size + i)}>
        <span className="md-thumb">
          {item.versions[0]?.thumbnail_url && <ReviewThumbnail url={item.versions[0].thumbnail_url} />}
          {item.kind === 'video' && <Play size={14} fill="currentColor" />}
        </span>
        <span className="md-item-title"><strong title={item.label}>{item.label}</strong>
          <small><span data-level={severity(item)}>{item.decision?.unconfirmed_ids?.length ? '部分已回收' :
            item.decision ? decisions[item.decision.type] : groupLabel(item)}</span>
            <i /> {item.versions.length} 个版本
            {item.versions.length > 2 && item.level !== 'exact' && Boolean(item.pairs?.length) &&
              !item.versions.some(version => version.match_id && version.match_id !== version.id) &&
              ' · ' + item.pairs!.length.toLocaleString() + ' 对匹配'}
          </small></span>
        <ChevronRight size={15} />
      </button>)}
      {error || (!items.length && <div className="md-empty" role="status">
        <Search size={22} />
        <strong>{results.isPending ? '正在读取分组…' : filtered ? '没有匹配的分组' : '当前列表为空'}</strong>
        {filtered && <button onClick={() => changeTab(tab)}>清除筛选</button>}
      </div>)}
    </div>
    {paging}
    <div className="md-rail-foot">显示 {items.length} 组 · {items.reduce((sum, g) => sum + g.versions.length, 0)} 个版本</div>
  </aside>;

  const detailPanel = group && rows ? <section className="md-review" data-active-group={group.id}
    aria-label={group.label + '版本对比'}>
    <header className="md-review-head">
      <div>
        <button className="md-mobile-back" aria-label="返回分组" onClick={() => {
          setDetail(false);
          requestAnimationFrame(() => activeRow.current?.focus());
        }}><ArrowLeft size={18} /></button>
        <h2 title={group.label}>{group.label}</h2>
        <span className="md-badge" data-level={severity(group)}>{groupLabel(group)}</span>
      </div>
      <div className="md-next"><span>{position + 1} / {rows.total}</span>
        <button aria-label="上一组" disabled={!position || command.busy} onClick={() => openAt(position - 1)}>
          <ChevronLeft size={17} />
        </button>
        <button aria-label="下一组" disabled={position === rows.total - 1 || command.busy} onClick={() => openAt(position + 1)}>
          <ChevronRight size={17} />
        </button>
      </div>
    </header>
    {tab === 'check' && !group.decision ? group.versions.length > 1 ?
      <Compare key={group.id} group={group} previous={choices.current.get(group.id)} busy={locked}
        onChange={choice => choices.current.set(group.id, choice)} onReview={(type, choice) => review(group, type, choice)} />
      : <div className="md-empty" role="alert">该组已没有可比较的版本，请重新扫描。</div>
      : <Resolved group={group} busy={locked} reopen={() => reopen(group)} openPlan={openPlan} />}
  </section> : <section className="md-blank">
    <Images size={29} />
    <h3>{results.isPending ? '正在读取分组…' : filtered ? '换个筛选条件试试' : '这一页已经看完了'}</h3>
    <p>{count ? '已选 ' + count + ' 个文件，执行前请检查待处理计划。' : '选择其他列表或新建扫描。'}</p>
    {count > 0 && <ConsoleButton variant="primary" onClick={openPlan}>查看待处理计划</ConsoleButton>}
  </section>;

  return <>
    <div className="md-desk-tabs">
      <div className="md-tabs" role="group" aria-label="扫描结果">
        {tabs.filter(([value]) => value !== 'new' || scan.mode === 'compare').map(([value, label]) =>
          <button key={value} data-tab={value} disabled={command.busy} aria-pressed={tab === value}
            onClick={() => changeTab(value)}>{label}<span>{rows?.counts[value] ?? '…'}</span></button>)}
      </div>
      <ConsoleButton size="sm" onClick={openPlan} data-action="plan" leadingIcon={<ListChecks size={16} />} disabled={command.busy}>
        {executing ? '正在执行计划' : plan.data?.status === 'uncertain' ? '查看核对结果' :
          count === 0 && plan.data?.status === 'completed' ? '查看处理回执' : '待处理计划' + (count > 0 ? ' · ' + count : '')}
      </ConsoleButton>
    </div>
    {!showPlan && command.error && <p className="md-note is-warn" role="alert">{command.error}</p>}
    {tab === 'new' ? error || (rows ? <><FreshFiles items={items} />{paging}</> : <div className="md-empty">正在读取新资源…</div>) :
      <div className="md-workbench" data-mobile-detail={Boolean(detail && group)}>
        {sidebar}{(!isMobile || detail) && detailPanel}
      </div>}
    <PlanDialog scan={scan} state={plan} open={showPlan} reopen={reopen} resetting={command.busy} onRescan={onRescan}
      resetError={command.error} onClose={record => { setShowPlan(false); command.reset(); if (record) changeTab('record'); }} />
  </>;
}
