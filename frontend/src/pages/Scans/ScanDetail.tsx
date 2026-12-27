import React, { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { scansApi } from '../../api/domain';
import { isSqliteId } from '../../utils/sqliteId';
import { useTitle } from '../../hooks/useTitle';
import { useResponsive } from '../../hooks/useResponsive';
import { formatBytes, formatDateTime } from '../../utils/format';
import type { DuplicateGroup } from '../../types';
import { DedupePlanModal } from './DedupePlanModal';
import { ScanMetrics } from './ScanMetrics';
import { ScanDeleteButton } from '../../components/scans/ScanDeleteButton';
import { PageHeader } from '../../components/ui/PageHeader';
import { DataPanel } from '../../components/ui/DataPanel';
import { ActionBar } from '../../components/ui/ActionBar';
import { ResponsiveDescriptions } from '../../components/ui/ResponsiveDescriptions';
import { ResponsiveDataView } from '../../components/ui/ResponsiveDataView';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { CodePath } from '../../components/ui/CodePath';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import { useConsoleToast } from '../../components/ui/ConsoleToast';
import { DedupeDiagnosticModal } from '../../components/dedupe/DedupeDiagnosticModal';

export const ScanDetailPage: React.FC = () => {
  const { id: scanId = '' } = useParams<{ id: string }>();
  const { isMobile } = useResponsive();
  const validScanId = isSqliteId(scanId);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useConsoleToast();
  useTitle('扫描详情 #' + (validScanId ? scanId : '—'));

  const [planModalOpen, setPlanModalOpen] = useState(false);
  const [diagnosticOpen, setDiagnosticOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [expandedGroupIds, setExpandedGroupIds] = useState<number[]>([]);

  useEffect(() => {
    setPage(1);
    setExpandedGroupIds([]);
    setPlanModalOpen(false);
    setDiagnosticOpen(false);
  }, [scanId]);

  const deleteScanMutation = useMutation({
    mutationFn: () => scansApi.deleteScan(scanId),
    onSuccess: () => {
      toast.success('扫描 #' + scanId + ' 已成功删除');
      queryClient.invalidateQueries({ queryKey: ['scansList'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardSummary'] });
      navigate('/scans');
    },
    onError: (err: Error) => toast.error(err.message || '删除扫描失败'),
  });

  const {
    data: scan, isLoading: scanLoading, isError: scanError,
    error: scanFetchError, isFetching: scanFetching, refetch: refetchScan,
  } = useQuery({
    queryKey: ['scanDetail', scanId],
    queryFn: () => scansApi.getScanDetail(scanId),
    enabled: validScanId,
    refetchInterval: query => {
      const status = query.state.data?.status;
      return status === 'queued' || status === 'running' ? 3000 : false;
    },
  });

  const {
    data: groupsData, isLoading: groupsLoading, isError: groupsError,
    error: groupsFetchError, refetch: refetchGroups,
  } = useQuery({
    queryKey: ['scanGroups', scanId, page, pageSize],
    queryFn: () => scansApi.getScanGroups(scanId, page, pageSize),
    enabled: validScanId && scan?.status === 'completed',
  });

  const changePage = (nextPage: number, nextSize: number) => {
    setExpandedGroupIds([]);
    if (nextSize !== pageSize) {
      setPageSize(nextSize);
      setPage(1);
    } else {
      setPage(nextPage);
    }
  };

  const toggleGroup = (groupId: number) => {
    setExpandedGroupIds(current => current.includes(groupId)
      ? current.filter(id => id !== groupId)
      : [...current, groupId]);
  };

  const memberTable = (group: DuplicateGroup) => (
    <div className="nfc-duplicate-member-table nfc-v2-duplicate-member-table">
      <table className="nfc-v2-group-member-table">
        <thead><tr>
          <th scope="col">根目录</th>
          <th scope="col">相对路径</th>
          <th scope="col">完整路径</th>
          <th scope="col">大小</th>
        </tr></thead>
        <tbody>{group.members.map(member => (
          <tr key={member.id}>
            <td><span className="nfc-kind-badge">root #{member.root_id}</span></td>
            <td><CodePath value={member.relative_path} /></td>
            <td><CodePath value={member.path} /></td>
            <td className="nfc-v2-scan-number">{formatBytes(member.size)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );

  if (!validScanId || scanError || (!scanLoading && !scan)) {
    return (
      <div className="nfc-v2-scan-detail-error" role="alert">
        <h2>{!validScanId || (!scanLoading && !scan && !scanError)
          ? '扫描任务不存在' : '无法加载扫描详情'}</h2>
        <p>{scanFetchError instanceof Error ? scanFetchError.message
          : '未找到扫描任务 #' + (scanId || '—') + '，或扫描服务暂时不可用。'}</p>
        <ConsoleButton onClick={() => navigate('/scans')}>返回扫描列表</ConsoleButton>
        {validScanId && scanError && (
          <ConsoleButton onClick={() => refetchScan()}>重新加载</ConsoleButton>
        )}
      </div>
    );
  }

  if (scanLoading || !scan) {
    return <div className="nfc-centered-state nfc-v2-detail-loading" role="status">
      <span className="nfc-console-spinner" aria-hidden="true" /> 正在加载扫描详情…
    </div>;
  }

  const descriptionItems = [
    { label: '扫描 ID', value: <span className="nfc-mono">#{scanId}</span> },
    { label: '扫描模式', value: <span className="nfc-kind-badge">
      {scan.mode === 'isolate' ? '跨目录隔离' : '标准'}
    </span> },
    { label: '创建时间', value: formatDateTime(scan.created_at) },
    { label: '开始时间', value: scan.started_at ? formatDateTime(scan.started_at) : '—' },
    { label: '完成时间', value: scan.finished_at ? formatDateTime(scan.finished_at) : '—' },
  ];

  const groupItems: DuplicateGroup[] = groupsError ? [] : groupsData?.items || [];
  const groupsTotal = groupsError ? null : groupsData?.total;
  const refresh = (
    <ConsoleButton leadingIcon={<ConsoleIcon name="refresh" size={16} />}
      onClick={() => {
        refetchScan();
        if (scan.status === 'completed') refetchGroups();
      }} loading={scanFetching}>刷新</ConsoleButton>
  );
  const back = (
    <ConsoleButton leadingIcon={<ConsoleIcon name="arrow-left" size={16} />} variant={isMobile ? 'ghost' : 'secondary'}
      onClick={() => navigate('/scans')}>返回扫描列表</ConsoleButton>
  );
  const actions = (
    <ActionBar compact className="nfc-paper-scan-plans">
      {!isMobile && <>{back}{refresh}</>}
      {scan.status === 'completed' && scan.total_groups > 0 && (
        <>
          <ConsoleButton leadingIcon={<ConsoleIcon name="list-checks" size={16} />}
            onClick={() => setPlanModalOpen(true)}>经典去重</ConsoleButton>
          <ConsoleButton variant="primary" leadingIcon={<ConsoleIcon name="sliders" size={16} />}
            onClick={() => navigate('/scans/' + scanId + '/dedupe')}>
            高级去重
          </ConsoleButton>
        </>
      )}
      {isMobile && back}
    </ActionBar>
  );
  const showActionsAfterGroups = isMobile && scan.total_groups <= 1;

  return (
    <div className="nfc-operations-page nfc-scan-detail-page nfc-v2-scan-detail-page nfc-page-layout-detail nfc-record-workspace">
      <PageHeader
        title="扫描详情"
        description={
          <div className="nfc-plan-header-meta">
            <span className="nfc-mono">扫描 #{scanId}</span>
            <StatusBadge status={scan.status} />
            {scan.has_dependent_plan && <span className="nfc-kind-badge">已关联计划</span>}
          </div>
        }
        actions={!isMobile && actions}
      />

      {scan.error && (
        <div className="nfc-v2-detail-alert nfc-page-alert" role="alert">
          <strong>扫描执行失败</strong>
          <p>{scan.error}</p>
        </div>
      )}

      <DataPanel title={scan.name}
        description={scan.roots.map(root => root.split('/').filter(Boolean).pop() || root).join('、')}
        className="nfc-panel-flush nfc-scan-summary">
        <ScanMetrics scan={scan} />
        <details className="nfc-paper-scan-info" open={!isMobile}>
          <summary>扫描信息与操作<ConsoleIcon name="chevron-down" size={16} /></summary>
          <ResponsiveDescriptions items={descriptionItems} />
          <div className="nfc-root-list">
            <span className="nfc-root-list-label">扫描根目录</span>
            <div className="nfc-root-list-values">
              {scan.roots.map((root, index) => <CodePath value={root} key={index} />)}
            </div>
          </div>
          <ActionBar className="nfc-scan-snapshot-actions">
            {scan.status === 'completed' && scan.total_groups > 0 &&
              <a className="nfc-scan-evidence-link" href="#scan-group-evidence">查看重复组证据</a>}
            {isMobile && refresh}
            <ConsoleButton leadingIcon={<ConsoleIcon name="search" size={16} />}
              onClick={() => setDiagnosticOpen(true)}>重复诊断</ConsoleButton>
            <ScanDeleteButton key={scanId} scan={{ ...scan, id: scanId }}
              onDelete={() => deleteScanMutation.mutate()}
              loading={deleteScanMutation.isPending}
              buttonText="删除扫描" type="default" />
          </ActionBar>
        </details>
      </DataPanel>

      {isMobile && !showActionsAfterGroups && actions}
      {scan.status === 'completed' && (
        <div id="scan-group-evidence" tabIndex={-1} role="region" aria-label="重复组证据" className="nfc-scan-evidence-target">
        <DataPanel title="重复文件组"
          description={!isMobile && '展开重复组，核对文件路径和大小。'}
          action={<span className="nfc-panel-count">{groupsTotal ?? '—'} 组</span>}
          className="nfc-panel-flush nfc-v2-groups-panel" variant="dense">
          {!groupsError && !groupsLoading && expandedGroupIds.length > 0 && (
            <div className="nfc-record-controls nfc-record-selection">
              <span>{expandedGroupIds.length} 组已展开</span>
              <ConsoleButton size="sm" variant="ghost" onClick={() => setExpandedGroupIds([])}>收起成员列表</ConsoleButton>
            </div>
          )}
          {groupsError ? (
            <div className="nfc-v2-group-status" role="alert">
              <ConsoleEmpty title="重复文件组加载失败"
                description={groupsFetchError instanceof Error
                  ? groupsFetchError.message : '请检查连接或重新加载扫描结果。'}
                action={<ConsoleButton onClick={() => refetchGroups()}>重新加载</ConsoleButton>} />
            </div>
          ) : groupsLoading ? (
            <div className="nfc-v2-group-status" role="status">正在加载重复文件组…</div>
          ) : groupItems.length === 0 ? (
            <ConsoleEmpty title="暂无重复文件组"
              description="扫描已完成，但当前页没有发现重复组。" />
          ) : (
            <ResponsiveDataView
              desktop={
                <div className="nfc-v2-groups-table-scroll">
                  <table className="nfc-v2-groups-table">
                    <thead><tr>
                      <th scope="col">组 ID</th>
                      <th scope="col">内容哈希</th>
                      <th scope="col">单文件大小</th>
                      <th scope="col">重复副本</th>
                      <th scope="col">预计可释放</th>
                      <th scope="col">成员</th>
                    </tr></thead>
                    <tbody>{groupItems.map(group => {
                      const expanded = expandedGroupIds.includes(group.id);
                      return (
                        <React.Fragment key={group.id}>
                          <tr className={expanded ? 'nfc-record-selected' : undefined}>
                            <td><strong className="nfc-mono">#{group.id}</strong></td>
                            <td><span className="nfc-mono nfc-hash-value"
                              title={group.content_hash}>{group.content_hash.slice(0, 18)}…</span></td>
                            <td>{formatBytes(group.file_size)}</td>
                            <td className="nfc-v2-scan-number">{group.member_count} 份</td>
                            <td><strong className="nfc-data-emphasis">
                              {formatBytes(group.reclaimable_bytes)}
                            </strong></td>
                            <td>
                              <button type="button" className="nfc-v2-group-expand"
                                aria-expanded={expanded}
                                aria-controls={'nfc-group-members-' + group.id}
                                onClick={() => toggleGroup(group.id)}>
                                <ConsoleIcon name="chevron-right" size={15} />
                                {expanded ? '收起成员' : '查看成员'}
                              </button>
                            </td>
                          </tr>
                          {expanded && (
                            <tr className="nfc-v2-group-member-row">
                              <td colSpan={6} id={'nfc-group-members-' + group.id}>
                                {memberTable(group)}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}</tbody>
                  </table>
                </div>
              }
              mobile={
                <div className="nfc-mobile-record-list">
                  {groupItems.map(group => {
                    const expanded = expandedGroupIds.includes(group.id);
                    return <article className={'nfc-duplicate-group-mobile-card' + (expanded ? ' nfc-record-selected' : '')} key={group.id}>
                      <div className="nfc-paper-group-heading">
                        <strong>重复组 #{group.id} · {group.member_count} 份</strong>
                        <button type="button" className="nfc-v2-group-expand" aria-expanded={expanded}
                          aria-controls={'nfc-mobile-group-members-' + group.id} onClick={() => toggleGroup(group.id)}>
                          <ConsoleIcon name="chevron-right" size={15} />
                          {expanded ? '收起证据' : '查看证据'}
                        </button>
                      </div>
                      <div className="nfc-duplicate-member-list" id={'nfc-mobile-group-members-' + group.id}>
                        {(expanded ? group.members : group.members.slice(0, 2)).map(member => (
                          <div className="nfc-paper-group-member" key={member.id}>
                            <MediaThumbnail kind={mediaThumbnailKind(member.path) ?? 'file'} path={member.path} />
                            <div>
                              <strong>{member.path.slice(member.path.lastIndexOf('/') + 1)}</strong>
                              <small>{member.path.slice(0, member.path.lastIndexOf('/')) || '/'}</small>
                            </div>
                            <span>{formatBytes(member.size)}</span>
                            {expanded && <div className="nfc-paper-member-path">
                              <small>根目录 #{member.root_id}</small>
                              <CodePath value={member.path} />
                            </div>}
                          </div>
                        ))}
                        {!expanded && group.members.length > 2 &&
                          <button type="button" className="nfc-v2-group-expand" onClick={() => toggleGroup(group.id)}>
                            查看其余 {group.members.length - 2} 份
                          </button>}
                        {expanded && <div className="nfc-paper-group-proof">
                          单文件 {formatBytes(group.file_size)} · 预计可释放 {formatBytes(group.reclaimable_bytes)}
                          <span>内容哈希</span>
                          <code>{group.content_hash}</code>
                        </div>}
                      </div>
                    </article>
                  })}
                </div>
              }
            />
          )}
          {!groupsError && !groupsLoading && (groupsData?.total || 0) > (isMobile && page === 1 ? 10 : 0) && (
            <ConsolePagination page={page} pageSize={pageSize}
              total={groupsData?.total || 0} pageSizes={[10, 20, 50, 100]}
              onChange={changePage} />
          )}
        </DataPanel>
        </div>
      )}

      <aside className="nfc-paper-scan-note" aria-label="Plan 生命周期">
        <ConsoleIcon name="shield-check" size={16} />
        扫描结果是只读快照。计划冻结并通过校验后才能执行。
      </aside>
      {showActionsAfterGroups && actions}

      <DedupePlanModal scanId={scanId} open={planModalOpen}
        onClose={() => setPlanModalOpen(false)} />
      <DedupeDiagnosticModal open={diagnosticOpen}
        onClose={() => setDiagnosticOpen(false)} scanJobId={scanId} />
    </div>
  );
};
