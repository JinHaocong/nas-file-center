import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import { CodePath } from '../ui/CodePath';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { ConsolePagination } from '../ui/ConsolePagination';

import { getStructuredApiError } from '../../api/errors';

import { workflowRunDirectoryName, workflowRunResultQuery, workflowRunStage, type WorkflowRunSnapshot } from './WorkflowRunActivity';

import type { WorkflowQuickRunResult } from '../../types/workflow';

const outcomeLabels: Record<WorkflowQuickRunResult['outcome'], string> = {
  completed: '完成', partial: '部分完成', failed: '失败', cancelled: '已取消',
};

/** Display the common conflicts in Chinese while preserving any recorded failure detail. */
function failureReason(reason: string | null) {
  if (reason === 'target already exists' || reason?.startsWith('[Errno 17]')) return '目标位置已有同名项目';
  return reason;
}

/** Keep the last two path segments readable in the inline failure row. */
function failurePathLabel(path: string) {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : path;
}

/** Replace the meter with a committed result while keeping the step track in place. */
export function WorkflowRunResultPanel({ run, children }: { run: WorkflowRunSnapshot; children: ReactNode }) {
  const [failureDisclosure, setFailureDisclosure] = useState<boolean | null>(null);
  const [page, setPage] = useState(1);
  const query = useQuery(workflowRunResultQuery(run.account, run.receipt.jobId, run.executionId));
  const result = query.data;
  const openFailures = failureDisclosure ?? (result?.failed_count === 1);
  const pageQuery = useQuery(workflowRunResultQuery(run.account, run.receipt.jobId,
    openFailures && page > 1 ? run.executionId : null, page));

  if (!result) return <>
    <section className="nfc-run-receipt-progress" role="status" data-failed={run.execution?.status === 'failed' || undefined}>
      <header><h3><ConsoleIcon name={query.isError || run.execution?.status === 'failed' ? 'info' : 'clock'} size={17} />{workflowRunStage(run)}</h3></header>
      {query.isError ? <div className="nfc-run-receipt-error">
        <p>暂时无法读取执行回执。{getStructuredApiError(query.error).message}</p>
        <ConsoleButton size="sm" onClick={() => { void query.refetch(); }}>重新读取回执</ConsoleButton>
      </div> : <small>正在读取执行回执…</small>}
    </section>
    {children}
  </>;

  const { outcome, moved_count, renamed_count, other_completed_count, skipped_count, failed_count, unprocessed_count } = result;
  const tiles = [
    ...(moved_count > 0 || (!renamed_count && !other_completed_count) ? [{ label: '已移动', count: moved_count }] : []),
    ...(renamed_count > 0 ? [{ label: '已改名', count: renamed_count }] : []),
    ...(other_completed_count > 0 ? [{ label: '其他已完成', count: other_completed_count }] : []),
    { label: '已跳过', count: skipped_count },
    { label: '失败', count: failed_count, hasFailures: failed_count > 0 },
  ];
  const failurePage = page === 1 ? result : pageQuery.data;
  const sharedReason = failureReason(result.failure_reason);
  const title = outcome === 'failed' ? '执行失败' : outcome === 'cancelled' ? '执行已取消' : '整理已结束';

  return <>
    <section className="nfc-run-receipt-result" aria-label="执行结果" data-outcome={outcome}>
      <header><h3><ConsoleIcon name={outcome === 'failed' ? 'info' : 'check-circle'} size={16} />{title}</h3>
        <span className="nfc-run-result-status">{outcomeLabels[outcome]}</span></header>
      <dl className="nfc-run-result-counts">{tiles.map(tile => <div key={tile.label} data-failed={tile.hasFailures || undefined}>
        <dt>{tile.label}</dt><dd>{tile.count.toLocaleString()} <span>项</span></dd>
      </div>)}</dl>
      {unprocessed_count > 0 && <small>{unprocessed_count.toLocaleString()} 项尚未执行</small>}
      {outcome === 'failed' && failed_count === 0 && run.execution?.error && <small>{run.execution.error}</small>}
    </section>
    {children}
    {failed_count > 0 && <details className="nfc-run-failed-items" open={openFailures}
      onToggle={event => {
        const expanded = event.currentTarget.open;
        setFailureDisclosure(expanded);
        if (!expanded) setPage(1);
      }}>
      <summary><ConsoleIcon name="info" size={15} /><strong>{failed_count.toLocaleString()} 项待处理</strong>
        <span>{sharedReason ?? '查看失败原因'}</span>
        <ConsoleIcon name="chevron-down" size={14} />
      </summary>
      {openFailures && <div className="nfc-run-failed-list">
        {failurePage ? <ol>{failurePage.failed_items.map(item => {
          const path = item.target || item.source;
          const reason = failureReason(item.reason);
          return <li key={item.id}>
            <ConsoleIcon name="file-text" size={16} />
            <div><strong title={item.source}>{workflowRunDirectoryName(item.source)}</strong>
              <CodePath value={path} displayValue={failurePathLabel(path)} copy={false} />
              {(!sharedReason || reason !== sharedReason) && <small>{reason ?? '任务未记录失败原因'}</small>}
            </div>
          </li>;
        })}</ol> : pageQuery.isError ? <div role="alert"><p>暂时无法读取本页失败项。</p>
          <ConsoleButton size="sm" onClick={() => { void pageQuery.refetch(); }}>重新读取</ConsoleButton>
        </div> : <p role="status">正在读取失败项…</p>}
        {failed_count > result.page_size && <ConsolePagination page={page} pageSize={result.page_size} total={failed_count}
          pageSizes={[result.page_size]} onChange={setPage} />}
      </div>}
    </details>}
    {result.result_directory && !query.isError && <div className="nfc-run-result-directory">
      <span>结果目录</span><div><ConsoleIcon name="folder" size={14} /><CodePath value={result.result_directory} /></div>
    </div>}
  </>;
}
