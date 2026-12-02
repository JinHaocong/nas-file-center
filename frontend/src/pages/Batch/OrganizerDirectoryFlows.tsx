import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { commonDirectoryPrefix } from '../../components/ui/PathPrefixDisclosure';
import { mediaOrganizerBatchApi, type DirectoryFlow, type MediaBatchPreviewUnit } from '../../api/mediaOrganizerBatch';

type Side = 'source' | 'target';
type Counts = DirectoryFlow['counts'];
interface FlowNode { path: string; counts: Counts }
interface Pick { side: Side; path: string }
const treePageSize = 8;
const tablePageSize = 20;
const kindLabels = { P: '图片', V: '视频', Other: '其他文件', Directory: '目录' } as const;
const kinds = ['P', 'V', 'Other', 'Directory'] as const;

/** Count directories as directories even when the same archive lift also includes loose files. */
function quantity(counts: Counts, describeMedia = false) {
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const suffix = counts.P === total ? (describeMedia ? '张图片' : '张') : counts.Directory === total ? '个目录'
    : counts.V === total ? (describeMedia ? '个视频' : '个') : counts.Other === total ? '个文件' : '项';
  return `${total.toLocaleString()} ${suffix}`;
}

/** Fold complete edge counts into the nodes on one side of the diagram. */
function collectNodes(flows: DirectoryFlow[], side: Side): FlowNode[] {
  const nodes = new Map<string, Counts>();
  for (const flow of flows) {
    const counts = nodes.get(flow[side]) ?? {};
    for (const kind of kinds) {
      if (flow.counts[kind]) counts[kind] = (counts[kind] ?? 0) + flow.counts[kind]!;
    }
    nodes.set(flow[side], counts);
  }
  return Array.from(nodes, ([path, counts]) => ({ path, counts }));
}

/** Keep the relative parent on nested branches so identically named folders stay distinguishable. */
function branchName(path: string, unit: string) {
  if (path === unit) return '作品根目录';
  if (path.startsWith(unit === '/' ? '/' : unit + '/')) return path.slice(unit === '/' ? 1 : unit.length + 1);
  return path;
}

/** Explain the bucket actually planned, using only the decision and groups stored in that report. */
function bucketReason(unit: MediaBatchPreviewUnit, group: MediaBatchPreviewUnit['groups'][number]) {
  const rule = unit.bucket_rule;
  if (rule?.mode === 'lift_existing_buckets') return '识别到已经整理的分类桶，整桶上提到作者目录，保留原桶内的文件。';
  if (rule?.mode === 'preserve_numbered_groups') return '保留原有编号分组，将各组提到作品根目录，并在各组内独立编号。';
  if (rule?.mode !== 'type_and_capacity' || !group.kind) return;
  const totals = { P: 0, V: 0, Other: 0 };
  for (const item of unit.groups) {
    if (!item.kind) return;
    totals[item.kind] += item.count;
  }
  if (group.kind === 'Other') return `本次有 ${group.count.toLocaleString()} 个其他文件，集中归入 Other 目录。`;
  const kind = group.kind;
  const limit = rule.limits[kind];
  if (!Number.isSafeInteger(limit) || limit < 1) return;
  const media = kind === 'P' ? '图片' : '视频';
  const suffix = kind === 'P' ? '张' : '个';
  const amount = (count: number) => `${count.toLocaleString()} ${suffix}`;
  const sameKind = unit.groups.filter(item => item.kind === kind);
  if (sameKind.length === 1) {
    const mediaSummary = (['P', 'V', 'Other'] as const).filter(k => totals[k])
      .map(k => quantity({ [k]: totals[k] }, true)).join('、');
    return `本单元含 ${mediaSummary}，按类型分桶。${media}未超过每桶 ${amount(limit)}的上限，归入一个 ${kind} 桶。`;
  }
  const index = sameKind.indexOf(group);
  const ordinal = ['第一桶', '第二桶', '第三桶'][index] ?? `第 ${index + 1} 桶`;
  const allocation = index === sameKind.length - 1 && group.count < limit
    ? `余下 ${amount(group.count)}进入${ordinal}。` : `${ordinal}装入 ${amount(group.count)}。`;
  return `本单元共 ${amount(totals[kind])}${media}，每桶上限 ${amount(limit)}。${allocation}`;
}

/** Show the selected reason together with the exact incoming contributions, also for legacy reports. */
function BucketReceipt({ unit, group, active, links }: {
  unit: MediaBatchPreviewUnit; group: MediaBatchPreviewUnit['groups'][number]; active: FlowNode; links: DirectoryFlow[];
}) {
  const reason = bucketReason(unit, group);
  const name = group.name.replace(/ \[.*\]$/, '');
  const shown = links.slice(0, 8);
  const explanation = reason ?? `本桶共 ${quantity(active.counts)}。这份预览未记录当时使用的分桶规则。`;
  return <section className="nfc-bucket-receipt" aria-label="目标桶说明" aria-live="polite">
    <header><i><ConsoleIcon name="file-search" size={16} /></i><h4>{reason ? '为什么这样整理' : '可核对的数量'}</h4><code title={group.name}>{name}</code></header>
    <dl>
      <div><dt>{reason ? '分桶依据' : '目标数量'}</dt>
        <dd>{explanation.split(/([\d,]+ [张个])/).map((part, index) => index % 2 ? <b key={index}>{part}</b> : part)}</dd></div>
      <div><dt>文件来源</dt><dd className="nfc-bucket-origins">
        {shown.map((flow, index) => <span key={flow.source}>{index > 0 && <small aria-hidden="true">+</small>}
          <span className="nfc-bucket-origin" title={flow.source}>{branchName(flow.source, unit.unit) + ' ' + quantity(flow.counts)}</span></span>)}
        {links.length > shown.length && <small>另有 {links.length - shown.length} 个来源，详见全部目录映射</small>}
      </dd></div>
    </dl>
  </section>;
}

/** Measure the row ends after wrapping, pagination and resizing; draw only currently visible links. */
function FlowLines({ flows }: { flows: DirectoryFlow[] }) {
  const svg = useRef<SVGSVGElement>(null);
  const [lines, setLines] = useState<{ path: string; x1: number; y1: number; x2: number; y2: number }[]>([]);
  useLayoutEffect(() => {
    const container = svg.current?.parentElement;
    if (!container) return;
    const points = { source: new Map<string, HTMLElement>(), target: new Map<string, HTMLElement>() };
    const nodes = container.querySelectorAll<HTMLElement>('[data-flow-side][data-flow-path]');
    for (const node of nodes) points[node.dataset.flowSide as Side].set(node.dataset.flowPath!, node);
    const measure = () => {
      const rect = container.getBoundingClientRect();
      const next = [];
      for (const flow of flows) {
        const left = points.source.get(flow.source)?.getBoundingClientRect();
        const right = points.target.get(flow.target)?.getBoundingClientRect();
        if (!left || !right || right.left <= left.right) continue;
        const x1 = left.right - rect.left, x2 = right.left - rect.left;
        const y1 = left.top + left.height / 2 - rect.top, y2 = right.top + right.height / 2 - rect.top;
        const bend = (x2 - x1) * .58;
        next.push({ x1, y1, x2, y2, path: `M${x1} ${y1} C${x1 + bend} ${y1},${x2 - bend} ${y2},${x2} ${y2}` });
      }
      setLines(next);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(container);
    for (const node of nodes) observer?.observe(node);
    return () => observer?.disconnect();
  }, [flows]);
  return <svg ref={svg} className="nfc-flow-lines" aria-hidden="true" focusable="false">
    {lines.map(line => <g key={line.path}><path d={line.path} /><circle cx={line.x1} cy={line.y1} r="2.1" />
      <circle cx={line.x2} cy={line.y2} r="2.1" /></g>)}
  </svg>;
}

/** Expose each source/target path and all counts with native keyboard-operable buttons. */
function FlowTree({ side, nodes, page, onPage, unit, picked, matches, onSelect, destinations }: {
  side: Side; nodes: FlowNode[]; page: number; onPage: (page: number) => void; unit: string;
  picked: Pick; matches: Set<string>; onSelect: (side: Side, path: string, pointer: boolean) => void; destinations: Set<string>;
}) {
  const source = side === 'source';
  const label = source ? '整理前' : '整理后';
  const root = nodes.every(node => node.path === unit || node.path.startsWith(unit + '/'))
    ? unit : commonDirectoryPrefix([unit, ...nodes.map(node => node.path)]) ?? '/';
  const pageCount = Math.ceil(nodes.length / treePageSize);
  return <section className="nfc-flow-side" aria-label={label + '目录树'}>
    <header><strong>{label}</strong><small>{nodes.length.toLocaleString()} 个{source ? '来源目录' : nodes.every(n => destinations.has(n.path)) ? '目标桶' : '目标位置'}</small></header>
    <div className="nfc-flow-root" title={root}><ConsoleIcon name="chevron-down" size={12} />
      <ConsoleIcon name="folder-open" size={16} /><b>{root.split('/').filter(Boolean).at(-1) ?? '/'}</b></div>
    <div className="nfc-flow-branches">{nodes.slice((page - 1) * treePageSize, page * treePageSize).map(node => {
      const name = branchName(node.path, root);
      const selected = picked.path === node.path && picked.side === side;
      const linked = picked.side !== side && matches.has(node.path);
      const media = kinds.filter(kind => node.counts[kind]).map(kind => kindLabels[kind]).join('、');
      return <button type="button" key={node.path} title={node.path} data-flow-side={side} data-flow-path={node.path}
        aria-pressed={selected} data-linked={linked || undefined} onClick={event => onSelect(side, node.path, Boolean(event?.detail))}>
        <span className="nfc-flow-folder"><ConsoleIcon name="folder" size={17} /></span>
        <span className="nfc-flow-name"><strong>{name}</strong><small>{media}{destinations.has(node.path) ? '桶' : ''}</small></span>
        <span className="nfc-flow-count">{quantity(node.counts)}</span>
      </button>;
    })}</div>
    {pageCount > 1 && <nav className="nfc-flow-pager" aria-label={label + '目录分页'}>
      <button type="button" aria-label={label + '上一页'} disabled={page <= 1} onClick={() => onPage(page - 1)}><ConsoleIcon name="chevron-left" size={14} /></button>
      <span>{page} / {pageCount}</span>
      <button type="button" aria-label={label + '下一页'} disabled={page >= pageCount} onClick={() => onPage(page + 1)}><ConsoleIcon name="chevron-right" size={14} /></button>
    </nav>}
  </section>;
}

/** Select in either direction; the counts and the disclosures share the exact same recorded edges. */
function DirectoryFlowGraph({ unit, flows }: { unit: MediaBatchPreviewUnit; flows: DirectoryFlow[] }) {
  const nodes = useMemo(() => ({ source: collectNodes(flows, 'source'), target: collectNodes(flows, 'target') }), [flows]);
  const [picked, setPicked] = useState<Pick>({ side: 'source', path: nodes.source[0].path });
  const [pages, setPages] = useState({ source: 1, target: 1 });
  const [tablePage, setTablePage] = useState(1);
  const canvas = useRef<HTMLDivElement>(null);
  const revealMatch = useRef(false);
  const destinations = useMemo(() => new Set(unit.groups.map(group => group.destination)), [unit.groups]);
  const opposite: Side = picked.side === 'source' ? 'target' : 'source';
  const links = useMemo(() => flows.filter(flow => flow[picked.side] === picked.path), [flows, picked]);
  const matches = new Set(links.map(flow => flow[opposite]));
  const active = nodes[picked.side].find(node => node.path === picked.path)!;
  const targetGroup = picked.side === 'target' ? unit.groups.find(group => group.destination === picked.path) : undefined;
  const targetBuckets = links.every(flow => destinations.has(flow.target));
  const counterpart = picked.side === 'target' ? '来源目录' : targetBuckets ? '目标桶' : '目标位置';
  const same = links.length === 1 && links[0].source === links[0].target;
  const clipped = links.length > 4;
  const detail = links.slice(0, 4).map(flow => {
    const path = flow[opposite];
    const branch = branchName(path, unit.unit);
    const label = opposite === 'target' && destinations.has(path) ? branch.replace(/ \[[^\]]+\]$/, '') : branch;
    return `${label} ${quantity(flow.counts)}`;
  }).join('、');

  useLayoutEffect(() => {
    if (!revealMatch.current) return;
    revealMatch.current = false;
    const target = picked.side === 'target' && targetGroup ? canvas.current?.parentElement?.querySelector<HTMLElement>('.nfc-bucket-receipt')
      : canvas.current?.querySelector<HTMLElement>('button[data-linked]');
    if (target && canvas.current!.clientWidth <= 480) {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      target.scrollIntoView({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
    }
  }, [picked, targetGroup]);

  /** Bring a linked page into view if the current opposite page contains no matching node. */
  function select(side: Side, path: string, pointer: boolean) {
    const other: Side = side === 'source' ? 'target' : 'source';
    const related = new Set(flows.filter(flow => flow[side] === path).map(flow => flow[other]));
    const visible = nodes[other].slice((pages[other] - 1) * treePageSize, pages[other] * treePageSize);
    if (!visible.some(node => related.has(node.path))) {
      const first = nodes[other].findIndex(node => related.has(node.path));
      setPages(previous => ({ ...previous, [other]: 1 + Math.floor(first / treePageSize) }));
    }
    revealMatch.current = pointer;
    setPicked({ side, path });
  }
  return <div className="nfc-flow-view"><section className="nfc-flow-panel" aria-label="目录结构变化">
    <header className="nfc-flow-header"><span><ConsoleIcon name="git-compare" size={17} /><h4>目录结构变化</h4></span><small>点击目录查看对应关系</small></header>
    <div ref={canvas} className="nfc-flow-canvas">{(['source', 'target'] as const).map(side => <FlowTree key={side} side={side}
      nodes={nodes[side]} unit={unit.unit} page={pages[side]} onPage={page => setPages(previous => ({ ...previous, [side]: page }))}
      picked={picked} matches={matches} onSelect={select} destinations={destinations} />)}
      <FlowLines key={`${pages.source}/${pages.target}`} flows={links} />
    </div>
    {targetGroup ? <BucketReceipt unit={unit} group={targetGroup} active={active} links={links} /> :
    <div className="nfc-flow-receipt" role="status"><span className="nfc-flow-receipt-icon"><ConsoleIcon name="git-compare" size={18} /></span>
      <div><strong>{branchName(picked.path, unit.unit)} {picked.side === 'source' ? '→' : '←'} {links.length.toLocaleString()} 个{counterpart}</strong>
        <p>{quantity(active.counts, true)}{same ? '在原目录内按映射编号或保留' : picked.side === 'source' ? '分配至 ' : '来自 '}{same ? '' : detail}{clipped ? ' 等，详见全部目录映射' : ''}</p></div>
    </div>}
  </section>
    <details className="nfc-flow-mappings"><summary><ConsoleIcon name="list-checks" size={16} /><strong>查看全部目录映射</strong><small>{flows.length.toLocaleString()} 条</small><ConsoleIcon name="chevron-down" size={14} /></summary>
      <ul>{flows.slice((tablePage - 1) * tablePageSize, tablePage * tablePageSize).map(flow => <li key={JSON.stringify([flow.source, flow.target])}>
        <span title={flow.source}>{branchName(flow.source, unit.unit)}</span><ConsoleIcon name="arrow-right" size={13} />
        <strong title={flow.target}>{branchName(flow.target, unit.unit)}</strong><small>{quantity(flow.counts)}</small>
      </li>)}</ul>
      {flows.length > tablePageSize && <ConsolePagination page={tablePage} pageSize={tablePageSize} total={flows.length}
        pageSizes={[tablePageSize]} onChange={setTablePage} />}
    </details>
  </div>;
}

/** Fetch only while this specific inspector is mounted, never for all rows in a scan. */
export function OrganizerDirectoryFlows({ previewId, unit, cursor, fallback }: {
  previewId: string; unit: MediaBatchPreviewUnit; cursor: string; fallback: ReactNode;
}) {
  const query = useQuery({
    queryKey: ['organizer-directory-flows', previewId, cursor, unit.unit],
    queryFn: () => mediaOrganizerBatchApi.getDirectoryFlows(previewId, unit.unit, cursor),
    retry: false, staleTime: Infinity, gcTime: 60_000,
  });
  const report = query.data;
  if (query.isPending) return <p className="nfc-flow-message" role="status">正在读取目录映射…</p>;
  if (query.isError || report?.unit !== unit.unit) return <>
    <div className="nfc-flow-message" role="status">完整目录映射暂不可用。<ConsoleButton size="sm" variant="ghost"
      onClick={() => { void query.refetch(); }}>重试</ConsoleButton></div>{fallback}</>;
  if (report.too_many_relations) return <><p className="nfc-flow-message">目录关系较多，可分页查看完整文件映射。</p>{fallback}</>;
  if (!report.relations.length) return <>{fallback}</>;
  return <><DirectoryFlowGraph key={`${previewId}/${cursor}`} unit={unit} flows={report.relations} />
    {(Boolean(unit.wrapper_cleanup_count) || Boolean(unit.preserved_directory_paths?.length)) && <details className="nfc-flow-extra">
      <summary>清理与保留的目录</summary>{fallback}</details>}</>;
}
