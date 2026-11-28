import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { CodePath } from '../ui/CodePath';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { ConsolePagination } from '../ui/ConsolePagination';

import { getStructuredApiError } from '../../api/errors';

import { workflowRunResultQuery, workflowRunStage, type WorkflowRunSnapshot } from './WorkflowRunActivity';

import type { WorkflowQuickRunResult } from '../../types/workflow';

const outcomeLabels: Record<WorkflowQuickRunResult['outcome'], string> = {
  completed: '完成', partial: '部分完成', failed: '失败', cancelled: '已取消',
};

/** Display the common conflicts in Chinese while preserving any recorded failure detail. */
function failureReason(reason: string | null) {
  if (reason === 'target already exists' || reason?.startsWith('[Errno 17]')) return '目标位置已有同名项目。';
  return reason;
}

/** Replace the meter with a receipt sourced from the committed execution result. */
export function WorkflowRunResultPanel({ run }: { run: WorkflowRunSnapshot }) {
  const [openFailures, setOpenFailures] = useState(false);
  const [page, setPage] = useState(1);
  const failureId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const failureButton = useRef<HTMLButtonElement>(null);
  const query = useQuery(workflowRunResultQuery(run.account, run.receipt.jobId, run.executionId));
  const pageQuery = useQuery(workflowRunResultQuery(run.account, run.receipt.jobId,
    openFailures && page > 1 ? run.executionId : null, page));
  const result = query.data;

  useEffect(() => {
    if (openFailures) heading.current?.focus();
  }, [openFailures]);

  if (!result) return <section className="nfc-run-receipt-progress" role="status">
    <h3>{workflowRunStage(run)}</h3>
    {query.isError ? <div className="nfc-run-receipt-error">
      <p>暂时无法读取执行回执。{getStructuredApiError(query.error).message}</p>
      <ConsoleButton size="sm" onClick={() => { void query.refetch(); }}>重新读取回执</ConsoleButton>
    </div> : <small>正在读取执行回执…</small>}
  </section>;

  const { outcome, moved_count, renamed_count, other_completed_count, skipped_count, failed_count, unprocessed_count } = result;
  const tiles = [
    ...(moved_count > 0 || (!renamed_count && !other_completed_count) ? [{ label: '已移动', count: moved_count }] : []),
    ...(renamed_count > 0 ? [{ label: '已改名', count: renamed_count }] : []),
    ...(other_completed_count > 0 ? [{ label: '其他已完成', count: other_completed_count }] : []),
    { label: '已跳过', count: skipped_count },
    { label: '失败', count: failed_count, hasFailures: failed_count > 0 },
  ];
  const failurePage = page === 1 ? result : pageQuery.data;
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
    {failed_count > 0 && <>
      <div className="nfc-run-receipt-banner" data-tone="warning">
        <ConsoleIcon name="info" size={16} />
        <div><strong>{failed_count.toLocaleString()} 项{failed_count === 1 && result.failed_items[0]?.operation === 'move' ? '移动' : '执行'}失败</strong>
          <p>{failureReason(result.failure_reason) ?? '逐项查看失败原因。'}</p></div>
        <ConsoleButton ref={failureButton} size="sm" aria-expanded={openFailures} aria-controls={openFailures ? failureId : undefined}
          leadingIcon={<ConsoleIcon name={openFailures ? 'chevron-down' : 'arrow-right'} size={14} />}
          onClick={() => { setPage(1); setOpenFailures(!openFailures); }}>
          {openFailures ? '收起失败项' : '查看失败项'}
        </ConsoleButton>
      </div>
      {openFailures && <section id={failureId} className="nfc-run-failed-items" aria-labelledby={`${failureId}-heading`}>
        <h3 tabIndex={-1} ref={heading} id={`${failureId}-heading`}>失败项</h3>
        {failurePage ? <ol>{failurePage.failed_items.map(item => <li key={item.id}>
          <strong>第 {item.sequence} 项</strong><CodePath value={item.source} copy={false} />
          {item.target && item.target !== item.source && <CodePath value={item.target} copy={false} />}
          <small>{failureReason(item.reason) ?? '任务未记录失败原因'}</small>
        </li>)}</ol> : pageQuery.isError ? <div role="alert"><p>暂时无法读取本页失败项。</p>
          <ConsoleButton size="sm" onClick={() => { void pageQuery.refetch(); }}>重新读取</ConsoleButton>
        </div> : <p role="status">正在读取失败项…</p>}
        {failed_count > result.page_size && <ConsolePagination page={page} pageSize={result.page_size} total={failed_count}
          pageSizes={[result.page_size]} onChange={setPage} />}
        <ConsoleButton size="sm" onClick={() => { setOpenFailures(false); failureButton.current?.focus(); }}>收起失败项</ConsoleButton>
      </section>}
    </>}
    {result.result_directory && !query.isError && <div className="nfc-run-result-directory">
      <span>结果目录</span><CodePath value={result.result_directory} />
    </div>}
  </>;
}
