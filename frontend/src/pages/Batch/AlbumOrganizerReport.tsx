import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';

import { albumOrganizerApi, type AlbumBucket, type AlbumMonth, type AlbumPreview } from '../../api/albumOrganizer';
import { getStructuredApiError } from '../../api/errors';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';

const kinds = { P: '张', V: '段', live: '对', Other: '个' } as const;
const pageSizes = [25, 50, 100];

/** Display the proposed append range with the same padding as the final filenames. */
function bucketNote(bucket: AlbumBucket): string {
  const first = bucket.first_number?.toString().padStart(3, '0');
  const last = bucket.last_number?.toString().padStart(3, '0');
  const range = first && last ? first === last ? first : first + '–' + last : '';
  if (bucket.kind === 'Other') {
    return (bucket.is_new ? '新建目录' : '已有 ' + bucket.existing_count + ' 个') + ' · 保留原名';
  }
  if (!bucket.is_new) return '已有 ' + bucket.existing_count + ' ' + kinds[bucket.kind] + ' · 追加 ' + range;
  if (bucket.kind === 'live') return '新建目录 · 编号 ' + range;
  return '新建' + (bucket.kind === 'P' ? '图片' : '视频') + '桶 · ' + range;
}

/** Keep the full path available while shortening paths inside this album's report. */
function relativePath(path: string, root: string): string {
  const prefix = root.endsWith('/') ? root : root + '/';
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Render the same compact pills used in each state of the approved report. */
function Chip({ tone, children }: { tone: 'success' | 'warning'; children: ReactNode }) {
  return <span className={'nfc-album-chip is-' + tone}>{children}</span>;
}

/** Accessible select-all checkbox with the correct mixed state after a month is unchecked. */
function MonthSelection({ all, mixed, onChange, disabled }: {
  all: boolean; mixed: boolean; onChange: () => void; disabled: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (input.current) input.current.indeterminate = mixed; }, [mixed]);
  return <input ref={input} type="checkbox" aria-label="选择全部月份" checked={all}
    aria-checked={mixed ? 'mixed' : all} disabled={disabled} onChange={onChange} />;
}

/** Fetch only the requested page of the active month's persisted source-to-target mapping. */
function AlbumMappings({ preview, month }: { preview: AlbumPreview; month: string }) {
  const [pagination, setPagination] = useState({ page: 1, size: 25 });
  const mapping = useQuery({
    queryKey: ['albumOrganizerMapping', preview.job_id, month, pagination.page, pagination.size],
    queryFn: () => albumOrganizerApi.getMapping(preview.job_id, month, pagination.page, pagination.size),
  });
  if (mapping.isPending) return <p className="nfc-album-inline-state" role="status">正在读取路径映射…</p>;
  if (mapping.isError) return <div className="nfc-album-inline-state" role="alert">
    <p>{getStructuredApiError(mapping.error).message || '无法读取路径映射'}</p>
    <ConsoleButton size="sm" onClick={() => void mapping.refetch()}>重新读取</ConsoleButton>
  </div>;
  if (!mapping.data.items.length) return <p className="nfc-album-inline-state">此月份没有待移动文件。</p>;
  return <div className="nfc-album-mappings">
    {mapping.data.items.map((entry, index) => (
      <div className="nfc-album-mapping" key={entry.source}>
        <span className="nfc-album-map-index">{(mapping.data.page - 1) * mapping.data.page_size + index + 1}</span>
        <div>
          <code title={entry.source}>{relativePath(entry.source, preview.root)}</code>
          <code title={entry.target}><ConsoleIcon name="arrow-right" size={13} />{relativePath(entry.target, preview.root)}</code>
        </div>
      </div>
    ))}
    {mapping.data.total > pageSizes[0] && <ConsolePagination page={mapping.data.page}
      pageSize={mapping.data.page_size} pageSizes={pageSizes} total={mapping.data.total}
      onChange={(page, size) => setPagination({ page, size })} />}
  </div>;
}

/** Show each target bucket and its incremental numbering, or the exact planned paths. */
function MonthInspector({ month, preview, displayRoot }: { month: AlbumMonth; preview: AlbumPreview; displayRoot: string }) {
  const [showMappings, setShowMappings] = useState(false);
  return <aside className="nfc-album-inspector" aria-label="月份详情">
    <header>
      <div className="nfc-album-inspector-title"><ConsoleIcon name="folder" size={18} />
        <h3>{month.month}</h3><Chip tone="success">增量归档</Chip>
      </div>
      <code title={preview.root + '/' + month.month}>{displayRoot}/{month.month}</code>
    </header>
    <div role="group" className="nfc-album-detail-tabs" aria-label="月份详情视图">
      <button type="button" aria-pressed={!showMappings} onClick={() => setShowMappings(false)}>分桶预览</button>
      <button type="button" aria-pressed={showMappings} onClick={() => setShowMappings(true)}>路径映射</button>
    </div>
    {showMappings ? <AlbumMappings month={month.month} preview={preview} /> : <div className="nfc-album-buckets">
      {month.buckets.map(bucket => (
        <div className="nfc-album-bucket" key={bucket.name}>
          <span className="nfc-album-bucket-icon"><ConsoleIcon name={bucket.kind === 'live' ? 'link' : 'folder'} size={16} /></span>
          <div><strong>{bucket.name}</strong><small>{bucketNote(bucket)}</small></div>
          <span className="nfc-album-bucket-delta">+{bucket.added_count} {kinds[bucket.kind]}</span>
        </div>
      ))}
      {!month.buckets.length && <p className="nfc-album-inline-state">此月份没有待归档的桶。</p>}
    </div>}
    <div className="nfc-album-inspector-footer"><ConsoleIcon name="check" size={15} />
      {showMappings ? '同一实况的照片与视频共用编号，整对移动' : '已有文件编号保留，新文件接着编号'}
    </div>
  </aside>;
}

const issuePageSize = 10;

/** Read review reasons without offering an operation that could separate a Live Photo. */
function IssueInspector({ preview, month, onBack }: { preview: AlbumPreview; month: string | null; onBack: () => void }) {
  const [page, setPage] = useState(1);
  const relevant = month ? preview.issues.filter(issue => issue.month === month) : preview.issues;
  const count = relevant.length;
  const issues = relevant.slice((page - 1) * issuePageSize, page * issuePageSize);
  return <aside className="nfc-album-inspector nfc-album-issues" aria-label="待核对详情">
    <header>
      <div className="nfc-album-inspector-title">
        <TriangleAlert size={18} aria-hidden="true" /><h3>待核对文件</h3><Chip tone="warning">{count} 个文件</Chip>
      </div>
      <p>{count ? '下列文件保留在备份入口，其余文件可以继续归档。' : '本次扫描没有待核对项。'}</p>
    </header>
    {!!issues.length && <div className="nfc-album-issue-list">
      {issues.map(issue => <article className="nfc-album-issue-card" key={issue.source + ':' + issue.code}>
        <div className="nfc-album-issue-title"><strong>{issue.name}</strong><Chip tone="warning">{issue.reason}</Chip></div>
        {issue.message && <p>{issue.message}</p>}
        <div className="nfc-album-issue-path">
          <code className="nfc-album-original-path" title={issue.source}>{relativePath(issue.source, preview.root)}</code>
          <span className="nfc-album-preserved"><ConsoleIcon name="folder" size={13} />保留原位置</span>
        </div>
      </article>)}
      {count > issuePageSize && <ConsolePagination page={page} pageSize={issuePageSize}
        pageSizes={[issuePageSize]} total={count} onChange={setPage} />}
    </div>}
    <div className="nfc-album-inspector-footer">
      <ConsoleButton className="nfc-album-button" size="sm" leadingIcon={<ConsoleIcon name="arrow-right" size={13} />}
        onClick={onBack}>查看可归档方案</ConsoleButton>
    </div>
  </aside>;
}

interface ReportProps {
  preview: AlbumPreview;
  displayRoot: string;
  selected: ReadonlySet<string>;
  onToggleMonth: (month: string) => void;
  onToggleAll: () => void;
  action: ReactNode;
  selectionDisabled?: boolean;
}

/** Render the month ledger, results summary and currently selected details. */
export function AlbumOrganizerReport({ preview, displayRoot, selected, onToggleMonth, onToggleAll, action, selectionDisabled = false }: ReportProps) {
  const [activeMonth, setActiveMonth] = useState(preview.months[0]?.month);
  const [showIssues, setShowIssues] = useState(() => !preview.months.length && Boolean(preview.issues.length));
  const [reviewMonth, setReviewMonth] = useState<string | null>(null);
  const inspector = useRef<HTMLDivElement>(null);
  const overview = useRef<HTMLButtonElement>(null);
  const reviews = useRef<HTMLButtonElement>(null);
  const summary = preview.summary;
  if (!summary) return null;
  const active = preview.months.find(month => month.month === activeMonth) ?? preview.months[0];
  const ready = preview.months.filter(month => month.file_count > 0);
  const chosen = ready.filter(month => selected.has(month.month));
  const fileCount = chosen.reduce((sum, month) => sum + month.file_count, 0);
  const held = chosen.reduce((sum, month) => sum + month.review_count, 0);

  /** Keep the tab reachable and reveal the newly selected detail on narrow viewports. */
  function openIssues(month: string | null = null) {
    setReviewMonth(month);
    setShowIssues(true);
    reviews.current?.focus({ preventScroll: true });
    if (window.matchMedia?.('(max-width: 740px)').matches) {
      inspector.current?.scrollIntoView({ block: 'nearest' });
    }
  }

  /** Preserve the month selection while leaving the review inspector. */
  function openBuckets(restoreFocus = false) {
    setShowIssues(false);
    if (restoreFocus) overview.current?.focus({ preventScroll: true });
  }

  /** Select a row's detail without changing its execution checkbox. */
  function openMonth(month: string) {
    setActiveMonth(month);
    openBuckets();
    if (window.matchMedia?.('(max-width: 740px)').matches) {
      inspector.current?.scrollIntoView({ block: 'nearest' });
    }
  }

  return <section className="nfc-album-report" aria-label="相册整理预览">
    <header className="nfc-album-report-title">
      <div><h2>相册整理预览</h2><p>只归档选中月份的可处理文件。</p></div>
      <Chip tone="success">扫描完成</Chip>
    </header>
    <div className="nfc-album-summary">
      <div><span>扫描到</span><strong>{summary.scanned_files}</strong><small>个新文件</small></div>
      <div><span>可归档</span><strong>{ready.length}</strong><small>个月 · {summary.ready_files} 个文件</small></div>
      <div><span>实况配对</span><strong>{summary.live_pairs}</strong><small>对 · {summary.live_pairs * 2} 个文件</small></div>
      <button type="button" className={'nfc-album-summary-review' + (summary.review_files ? ' has-issues' : '')}
        onClick={() => openIssues()} aria-label="查看待核对文件">
        <span>待核对{!!summary.review_files && <TriangleAlert size={14} aria-hidden="true" />}</span>
        <strong>{summary.review_files}</strong><small>个文件</small>
      </button>
    </div>
    <div className="nfc-album-report-body">
      <div className="nfc-album-months">
        <div className="nfc-album-months-heading"><h3>归档月份</h3>
          <div role="group" className="nfc-album-inline-tabs" aria-label="预览状态">
            <button type="button" ref={overview} aria-pressed={!showIssues} onClick={() => openBuckets()}>分桶预览</button>
            <button type="button" ref={reviews} aria-pressed={showIssues} onClick={() => openIssues()}>待核对 {summary.review_files}</button>
          </div>
        </div>
        {preview.months.length ? <table className="nfc-album-table" aria-label="按月归档明细">
          <thead><tr>
            <th className="nfc-album-check-cell" scope="col"><MonthSelection all={chosen.length > 0 && chosen.length === ready.length}
              mixed={chosen.length > 0 && chosen.length < ready.length} disabled={selectionDisabled || !ready.length}
              onChange={onToggleAll} /></th>
            <th scope="col">目标月份</th><th scope="col">图片</th><th scope="col">视频</th>
            <th scope="col">实况 / 对</th><th scope="col">Other</th><th scope="col">状态</th>
            <th className="nfc-album-row-arrow" scope="col"><span className="nfc-album-sr-only">详情</span></th>
          </tr></thead>
          <tbody>{preview.months.map(month => (
            <tr className={active?.month === month.month ? 'is-current' : undefined} key={month.month}>
              <td className="nfc-album-check-cell"><input type="checkbox" aria-label={'选择 ' + month.month}
                checked={selected.has(month.month) && month.file_count > 0} disabled={selectionDisabled || !month.file_count}
                onChange={() => onToggleMonth(month.month)} /></td>
              <td><button type="button" className="nfc-album-month-link" aria-pressed={active?.month === month.month && !showIssues}
                onClick={() => openMonth(month.month)}><ConsoleIcon name="folder" size={16} />{month.month}</button></td>
              <td>{month.photos}</td><td>{month.videos}</td><td>{month.live_pairs}</td><td>{month.other || '—'}</td>
              <td className="nfc-album-row-status">{month.review_count > 0
                ? <button type="button" className="nfc-album-issue-link" onClick={() => openIssues(month.month)}>{month.review_count} 个待核对</button>
                : month.file_count > 0 ? <Chip tone="success">可归档</Chip> : '—'}</td>
              <td className="nfc-album-row-arrow"><button type="button" aria-label={'查看 ' + month.month + ' 详情'}
                onClick={() => openMonth(month.month)}><ConsoleIcon name="chevron-right" size={15} /></button></td>
            </tr>
          ))}</tbody>
        </table> : <p className="nfc-album-inline-state">暂无可归档月份</p>}
        <div className="nfc-album-table-note">
          <ConsoleIcon name="layers" size={15} />图片每桶 200 个 · 视频每桶 50 个 · DNG 归图片
        </div>
      </div>
      <div ref={inspector} className="nfc-album-detail">
        {showIssues ? <IssueInspector key={reviewMonth ?? 'all'} month={reviewMonth} preview={preview} onBack={() => openBuckets(true)} />
          : active && <MonthInspector key={active.month} month={active} preview={preview} displayRoot={displayRoot} />}
      </div>
    </div>
    <footer className="nfc-album-report-footer">
      <div>
        <strong>已选 {chosen.length} 个月</strong>
        <span>预计移动 {fileCount} 个文件{held ? ' · ' + held + ' 个待核对文件保留原位' : ''}</span>
      </div>
      {action}
    </footer>
  </section>;
}
