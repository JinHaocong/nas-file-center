import React, { useState } from 'react';

import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { scansApi } from '../../api/domain';
import type { ScanJob } from '../../types';
import { useTitle } from '../../hooks/useTitle';
import { useResponsive } from '../../hooks/useResponsive';
import { formatBytes, formatDateTime } from '../../utils/format';
import { ScanCreateModal } from '../../components/scans/ScanCreateModal';
import { useConsoleToast } from '../../components/ui/ConsoleToast';
import { ScanDeleteButton } from '../../components/scans/ScanDeleteButton';
import { PageHeader } from '../../components/ui/PageHeader';
import { DataPanel } from '../../components/ui/DataPanel';
import { ActionBar } from '../../components/ui/ActionBar';
import { ResponsiveDataView } from '../../components/ui/ResponsiveDataView';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { MediaThumbnail } from '../../components/ui/MediaThumbnail';
import { DedupeDiagnosticModal } from '../../components/dedupe/DedupeDiagnosticModal';
import { ScanMetrics } from './ScanMetrics';

type ScanView = 'all' | 'active' | 'completed';

/** Identify scans that are still waiting for a result from the worker. */
function isActiveScan(scan: ScanJob): boolean {
  return scan.status === 'queued' || scan.status === 'running';
}

export const ScansPage: React.FC = () => {
  useTitle('精确去重');
  const { isMobile } = useResponsive();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useConsoleToast();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [view, setView] = useState<ScanView>('all');
  const [deletingId, setDeletingId] = useState<number | null>(null);

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['scansList', page, pageSize],
    queryFn: () => scansApi.listScans(page, pageSize),
    refetchInterval: query => {
      const items = query.state.data?.items || [];
      const hasActive = items.some(isActiveScan);
      return hasActive ? 3000 : false;
    },
  });

  const deleteScanMutation = useMutation({
    mutationFn: (id: number) => scansApi.deleteScan(id),
    onMutate: id => setDeletingId(id),
    onSuccess: (_, id) => {
      toast.success('扫描 #' + id + ' 已安全删除');
      queryClient.invalidateQueries({ queryKey: ['scansList'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardSummary'] });
      if (data?.items?.length === 1 && page > 1) {
        setPage(previous => previous - 1);
      }
    },
    onError: (err: Error) => {
      toast.error(err.message || '删除扫描失败');
    },
    onSettled: () => setDeletingId(null),
  });

  const pageItems: ScanJob[] = isError ? [] : data?.items || [];
  const activeScans = pageItems.filter(isActiveScan);
  const completedScans = pageItems.filter(scan => scan.status === 'completed');
  const itemsByView: Record<ScanView, ScanJob[]> = { all: pageItems, active: activeScans, completed: completedScans };
  const items = itemsByView[view];
  const hasActiveScan = activeScans.length > 0;
  const openScan = (id: number) => navigate('/scans/' + id);
  const changePage = (nextPage: number, nextSize: number) => {
    if (nextSize !== pageSize) {
      setPageSize(nextSize);
      setPage(1);
    } else {
      setPage(nextPage);
    }
  };
  const count = (value: number | null | undefined) =>
    value === null || value === undefined ? '—' : value.toLocaleString();
  const onlyScan = pageItems.length === 1 && data?.total === 1;
  const mobileSummary = hasActiveScan
    ? `${activeScans.length} 次进行中 · 自动刷新`
    : completedScans.length === pageItems.length
      ? `${completedScans.length} 次扫描已完成` : `${pageItems.length} 次扫描`;
  const newScan = (
    <ConsoleButton variant="primary" leadingIcon={<ConsoleIcon name="plus" size={16} />}
      onClick={() => setIsModalOpen(true)}>新建扫描</ConsoleButton>
  );
  const tools = (
    <ActionBar compact className="nfc-paper-scan-tools">
      <ConsoleButton loading={isFetching} variant={isMobile ? 'ghost' : 'secondary'}
        leadingIcon={<ConsoleIcon name="refresh" size={16} />}
        onClick={() => refetch()}>刷新</ConsoleButton>
      <ConsoleButton variant={isMobile ? 'ghost' : 'secondary'} leadingIcon={<ConsoleIcon name="search" size={16} />}
        onClick={() => setDiagnosticOpen(true)}>重复诊断</ConsoleButton>
      {!isMobile && newScan}
    </ActionBar>
  );

  return (
    <div className="nfc-operations-page nfc-scans-page nfc-v2-scans-page nfc-page-layout-ledger nfc-record-workspace">
      <PageHeader
        title="精确去重"
        description={isMobile && pageItems.length
          ? `${(data?.total ?? 0) > pageItems.length ? '本页 ' : ''}${mobileSummary}`
          : '选择目录查找重复文件，完成后可逐组核对。'}
        actions={isMobile ? null : tools}
      />
      {isMobile && !onlyScan && (pageItems.length > 0 || isError || isLoading) && newScan}
      <DataPanel title="扫描历史"
        action={<div className="nfc-v2-scan-panel-meta">
          {hasActiveScan && <span className="nfc-v2-scan-live-label">进行中 · 自动刷新</span>}
          <span className="nfc-panel-count">{isError || isLoading ? '—' : (data?.total ?? 0).toLocaleString()} 条记录</span>
        </div>}
        className="nfc-panel-flush" variant="dense">
        {!isError && !isLoading && pageItems.length > 0 && (!isMobile || !onlyScan || view !== 'all') && (
          <div className="nfc-record-controls">
            <span className="nfc-record-controls-label">本页状态</span>
            <div className="nfc-record-segments" role="group" aria-label="筛选本页扫描">
              {([['all', '全部'], ['active', '进行中'], ['completed', '已完成']] as const).map(([id, label]) => (
                <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}>
                  {label}<span>{itemsByView[id].length}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {isError ? (
          <div className="nfc-v2-scan-list-state" role="alert">
            <ConsoleEmpty title="扫描历史加载失败"
              description={error instanceof Error ? error.message : '请检查任务服务连接后重新加载。'}
              action={<ConsoleButton onClick={() => refetch()}>重新加载</ConsoleButton>} />
          </div>
        ) : isLoading ? (
          <div className="nfc-v2-scan-list-state" role="status">正在读取扫描历史…</div>
        ) : pageItems.length === 0 ? (
          <ConsoleEmpty title="暂无扫描记录"
            description="创建 fclones 精确扫描后，重复组与扫描进度会在这里显示。"
            action={<ConsoleButton variant="primary" onClick={() => setIsModalOpen(true)}>
              新建扫描
            </ConsoleButton>} />
        ) : items.length === 0 ? (
          <ConsoleEmpty title="本页没有符合状态的扫描"
            action={<ConsoleButton onClick={() => setView('all')}>查看本页全部</ConsoleButton>} />
        ) : (
          <ResponsiveDataView
            desktop={
              <div className="nfc-v2-scan-table-scroll">
                <table className="nfc-v2-scan-table">
                  <thead><tr>
                    <th scope="col">任务名称</th>
                    <th scope="col">模式</th>
                    <th scope="col">状态</th>
                    <th scope="col" className="nfc-v2-scan-number">重复组</th>
                    <th scope="col" className="nfc-v2-scan-number">重复文件</th>
                    <th scope="col" className="nfc-v2-scan-number">可释放空间</th>
                    <th scope="col">创建时间</th>
                    <th scope="col">操作</th>
                  </tr></thead>
                  <tbody>{items.map(scan => (
                    <tr key={scan.id}>
                      <td>
                        <button type="button" className="nfc-scan-name nfc-v2-scan-name"
                          onClick={() => openScan(scan.id)}>
                          <ConsoleIcon name="file-search" size={17} />
                          <span>{scan.name}</span>
                        </button>
                        <span className="nfc-v2-scan-id">#{scan.id}</span>
                        {scan.roots?.length > 0 && <small className="nfc-record-path-hint" title={scan.roots.join('\n')}>
                          {scan.roots[0]}{scan.roots.length > 1 && ` · 另有 ${scan.roots.length - 1} 个根目录`}
                        </small>}
                      </td>
                      <td><span className="nfc-kind-badge">
                        {scan.mode === 'isolate' ? '跨目录隔离' : '标准'}
                      </span></td>
                      <td><StatusBadge status={scan.status} /></td>
                      <td className="nfc-v2-scan-number">{count(scan.total_groups)}</td>
                      <td className="nfc-v2-scan-number">{count(scan.total_files_in_groups)}</td>
                      <td className="nfc-v2-scan-number">
                        <span className={scan.reclaimable_bytes > 0 ? 'nfc-data-emphasis' : 'nfc-table-muted'}>
                          {scan.reclaimable_bytes != null && (scan.reclaimable_bytes > 0 || scan.status === 'completed')
                            ? formatBytes(scan.reclaimable_bytes) : '—'}
                        </span>
                      </td>
                      <td className="nfc-v2-scan-date">{formatDateTime(scan.created_at)}</td>
                      <td><div className="nfc-row-actions">
                        <ConsoleButton size="sm" variant="ghost"
                          onClick={() => openScan(scan.id)}>查看详情</ConsoleButton>
                        <ScanDeleteButton key={scan.id} scan={scan}
                          onDelete={() => deleteScanMutation.mutateAsync(scan.id)}
                          loading={deletingId === scan.id} type="text" />
                      </div></td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            }
            mobile={
              <div className="nfc-mobile-record-list">
                {items.map(scan => (
                  <article className="nfc-scan-mobile-card" key={scan.id}>
                    <button type="button" className="nfc-paper-scan-heading" onClick={() => openScan(scan.id)}>
                      <span className="nfc-paper-scan-covers" aria-hidden="true">
                        {scan.roots?.length ? scan.roots.slice(0, 2).map(root =>
                          <MediaThumbnail key={root} kind="directory" path={root} />) : <ConsoleIcon name="layers" />}
                      </span>
                      <span className="nfc-paper-scan-copy">
                        <strong>{scan.name}</strong>
                        <span>
                          <time title={formatDateTime(scan.created_at)}>{formatDateTime(scan.created_at).split(' ')[0]}</time>
                          <StatusBadge status={scan.status} />
                        </span>
                        {!onlyScan && <small title={scan.roots?.join('\n')}>
                          {scan.mode === 'isolate' ? '跨目录隔离' : '标准'} · {scan.roots?.[0] || `#${scan.id}`}
                        </small>}
                      </span>
                      <ConsoleIcon name="chevron-right" size={17} />
                    </button>
                    <ScanMetrics scan={scan} />
                    <div className="nfc-paper-scan-actions">
                      <ConsoleButton variant="ghost" leadingIcon={<ConsoleIcon name="list-checks" size={15} />}
                        onClick={() => openScan(scan.id)}>查看详情</ConsoleButton>
                      {scan.status === 'completed' && scan.total_groups > 0 &&
                        <ConsoleButton variant="ghost" leadingIcon={<ConsoleIcon name="sliders" size={15} />}
                          onClick={() => navigate('/scans/' + scan.id + '/dedupe')}>高级去重</ConsoleButton>}
                      <ScanDeleteButton key={scan.id} scan={scan}
                        onDelete={() => deleteScanMutation.mutateAsync(scan.id)}
                        loading={deletingId === scan.id} type="text" size="middle" />
                    </div>
                  </article>
                ))}
              </div>
            }
          />
        )}
        {!isError && !isLoading && (data?.total || 0) > (isMobile && page === 1 ? 10 : 0) && (
          <ConsolePagination page={page} pageSize={pageSize}
            total={data?.total || 0} pageSizes={[10, 20, 50, 100]}
            onChange={changePage} />
        )}
      </DataPanel>
      {isMobile && <>
        {onlyScan && newScan}
        {tools}
        <nav className="nfc-paper-scan-related" aria-label="更多核对方式">
          <h2>更多核对方式</h2>
          <div>
            <Link to="/media-dedupe">
              <ConsoleIcon name="image" />
              <span>智能媒体去重<small>核对画面相似的照片与视频</small></span>
              <ConsoleIcon name="chevron-right" size={15} />
            </Link>
            <Link to="/directory-diff">
              <ConsoleIcon name="git-compare" />
              <span>双目录差异<small>对比两个目录的文件和路径</small></span>
              <ConsoleIcon name="chevron-right" size={15} />
            </Link>
          </div>
        </nav>
      </>}

      <ScanCreateModal open={isModalOpen} onClose={() => setIsModalOpen(false)} />

      <DedupeDiagnosticModal
        open={diagnosticOpen}
        onClose={() => setDiagnosticOpen(false)}
      />
    </div>
  );
};
