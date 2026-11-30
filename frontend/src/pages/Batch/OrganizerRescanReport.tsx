import { useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import { StatusBadge } from '../../components/ui/StatusBadge';

import { getStructuredApiError } from '../../api/errors';
import { mediaOrganizerBatchApi, type MediaRescanFilter, type OrganizerJobId } from '../../api/mediaOrganizerBatch';

const labels = { all: '全部', resolved: '已解决', new: '新增', kept: '仍有冲突' };
const tones = { resolved: 'completed', new: 'partial', kept: 'neutral' };
const filters = [['all', 'list-checks'], ['resolved', 'check'], ['new', 'plus'], ['kept', 'info']] as const;
const time = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Display the source or target recorded in the rescan with an optional live thumbnail. */
function RescanFile({ title, path }: { title: string; path?: string }) {
  if (!path) return null;
  const kind = mediaThumbnailKind(path);
  return <section className="nfc-organizer-rescan-file">
    <h4>{title}</h4>
    {kind && <MediaThumbnail path={path} kind={kind} size="cover" />}
    <strong>{path.split('/').at(-1)}</strong>
    <CodePath value={path} />
  </section>;
}

/** Compare a finished scanning round with its previous organizing result. */
export function OrganizerRescanReport({ batchId, previewId, previousPreviewId }: {
  batchId: OrganizerJobId;
  previewId: OrganizerJobId;
  previousPreviewId?: OrganizerJobId;
}) {
  const [filter, setFilter] = useState<MediaRescanFilter>('all');
  const [page, setPage] = useState({ index: 1, size: 25 });
  const [selected, setSelected] = useState<string>();
  const query = useQuery({
    queryKey: ['mediaOrganizerRescan', batchId, previewId, previousPreviewId, filter, page.index, page.size],
    queryFn: () => mediaOrganizerBatchApi.getRescan(batchId, previewId, filter, page.index, page.size, previousPreviewId),
    placeholderData: keepPreviousData,
    retry: false,
  });
  const result = query.data;
  const focus = result?.items.find(row => row.unit === selected) ?? result?.items[0];

  return <section className="nfc-organizer-rescan" aria-label="复扫变化">
    <header className="nfc-organizer-rescan-header">
      <div><h2><ConsoleIcon name="git-compare" size={16} />复扫变化</h2>
        {result && <p>上一轮 {time.format(new Date(result.previous_finished_at))} → 本轮 {time.format(new Date(result.current_finished_at))} · {result.selection}</p>}
      </div>
      {result && <div className="nfc-organizer-rescan-filters" role="group" aria-label="筛选复扫变化">
        {filters.map(([key, icon]) => <ConsoleButton key={key} size="sm" variant="secondary"
          leadingIcon={<ConsoleIcon name={icon} size={14} />} aria-pressed={filter === key}
          data-change={key} disabled={query.isPlaceholderData} onClick={() => {
            setFilter(key);
            setSelected(undefined);
            setPage(current => ({ ...current, index: 1 }));
          }}>{labels[key]} {key === 'all' ? Object.values(result.counts).reduce((sum, count) => sum + count, 0) : result.counts[key]}
        </ConsoleButton>)}
      </div>}
    </header>
    {query.isError && <p className="nfc-v2-batch-error" role="alert">{getStructuredApiError(query.error).message || '无法读取复扫变化'}</p>}
    {query.isPending && <p className="nfc-form-note" role="status">正在比对两轮扫描结果…</p>}
    {result && <div className="nfc-organizer-rescan-grid">
      <section className="nfc-organizer-result-list">
        <header><h3>变化清单</h3><span>共 {result.filtered_total} 处</span></header>
        <div className="nfc-organizer-result-scroll" aria-busy={query.isPlaceholderData || undefined}>
          {result.items.length ? <table className="nfc-v2-batch-media-table nfc-organizer-rescan-table">
            <thead><tr><th scope="col">目录</th><th scope="col">与上一轮相比</th></tr></thead>
            <tbody>{result.items.map(row => <tr key={row.unit} data-change={row.change} data-selected={focus === row || undefined}>
              <td><button type="button" className="nfc-organizer-result-trigger" aria-pressed={focus === row}
                title={row.unit} onClick={() => setSelected(row.unit)}>
                <ConsoleIcon name="folder" size={16} />
                <span>{row.unit.replace(result.selection.replace(/\/$/, '') + '/', '')}
                  {row.reason && <small>{row.reason}</small>}</span>
              </button></td>
              <td><StatusBadge status={tones[row.change]} label={labels[row.change]} /></td>
            </tr>)}</tbody>
          </table> : <ConsoleEmpty title="没有符合筛选条件的变化" />}
        </div>
        {result.filtered_total > page.size && <ConsolePagination page={page.index} pageSize={page.size}
          total={result.filtered_total} pageSizes={[10, 25, 50, 100]}
          onChange={(index, size) => { setSelected(undefined); setPage({ index, size }); }} />}
        <footer className="nfc-organizer-rescan-footer">本轮剩余 {result.counts.kept + result.counts.new} 处冲突</footer>
      </section>
      {focus && <aside className="nfc-organizer-result-detail nfc-organizer-rescan-detail" aria-label="变化详情">
        <header><strong>变化详情</strong><StatusBadge status={tones[focus.change]} label={labels[focus.change]} /></header>
        <div className="nfc-organizer-result-detail-content" key={focus.unit}>
          <h3>{focus.unit.replace(result.selection.replace(/\/$/, '') + '/', '') || focus.unit}</h3>
          <div className="nfc-organizer-result-conflict-note" data-reviewed={focus.change === 'resolved' || undefined}>
            <ConsoleIcon name={focus.change === 'resolved' ? 'check-circle' : 'info'} size={16} />
            <div><strong>{focus.change === 'resolved' ? '本轮未再发现此冲突' : focus.reason || '仍需核对整理目录'}</strong>
              <p>{focus.change === 'new' ? '上一轮未发现此冲突。' : focus.change === 'kept'
                ? '上一轮也有这处冲突记录。' : '已从本轮冲突清单移除。'}</p></div>
          </div>
          {(focus.source_path || focus.target_path) && <div className="nfc-organizer-conflict-pair">
            <RescanFile title="来源文件" path={focus.source_path} />
            <RescanFile title="目标路径" path={focus.target_path} />
          </div>}
          {!focus.source_path && !focus.target_path && <CodePath value={focus.unit} />}
        </div>
        <footer className="nfc-organizer-rescan-footer"><span>{result.selection}</span>
          <Link className="nfc-console-button nfc-console-button-primary" to={'/dashboard?' + new URLSearchParams({ directory: focus.unit })}>
            <ConsoleIcon name="folder-open" size={15} />定位目录
          </Link>
        </footer>
      </aside>}
    </div>}
  </section>;
}
