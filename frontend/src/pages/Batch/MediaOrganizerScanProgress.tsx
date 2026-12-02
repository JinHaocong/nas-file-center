import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';

import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { relativePathLabel } from '../../components/ui/PathPrefixDisclosure';

import type { MediaBatchPreview, MediaBatchScanProgress } from '../../api/mediaOrganizerBatch';

import { formatElapsed } from '../../utils/format';
import type { TaskStatus } from '../../types/task';

const phaseLabels = {
  preparing: '准备扫描目录', attachments: '检查可回收附带文件', semantic: '扫描非 Luolcy 目录',
  luolcy: '扫描 Luolcy 目录', writing: '写入预览报告',
} satisfies Record<MediaBatchScanProgress['phase'], string>;

const statusLabels = {
  queued: '等待扫描 · 已加入队列', running: '正在扫描目录', paused: '扫描已暂停',
  cancel_requested: '正在取消扫描', completed: '扫描完成', cancelled: '目录扫描已取消', failed: '目录扫描失败',
} satisfies Record<TaskStatus, string>;

const numberFormat = new Intl.NumberFormat('zh-CN');

/** Briefly acknowledge the first good response after a connection interruption. */
function useRecoveryFeedback(reconnecting: boolean) {
  const interrupted = useRef(false);
  const [recovered, setRecovered] = useState(false);
  useEffect(() => {
    if (reconnecting) {
      interrupted.current = true;
      setRecovered(false);
      return;
    }
    if (!interrupted.current) return;
    interrupted.current = false;
    setRecovered(true);
    const timer = setTimeout(() => setRecovered(false), 3000);
    return () => clearTimeout(timer);
  }, [reconnecting]);
  return recovered;
}

/** The scan receipt uses final report totals, even when the last live sample was incomplete. */
function ScanReceipt({ summary }: { summary: NonNullable<MediaBatchPreview['summary']> }) {
  const recycle = summary.recycle_count ?? 0;
  const counts = [
    [summary.ready_count - recycle, '个待整理'], [summary.blocked_count, '个冲突'],
    [recycle, '个待回收'], [summary.needs_assignment_count ?? 0, '个待确认归属'],
  ] as const;
  const outcomes = counts.filter(([count]) => count > 0).map(([count, label]) => `${numberFormat.format(count)} ${label}`);
  if (!outcomes.length) {
    if (summary.already_organized_count) outcomes.push(`${numberFormat.format(summary.already_organized_count)} 项已整理`);
    if (summary.skipped_count) outcomes.push(`跳过 ${numberFormat.format(summary.skipped_count)} 项`);
    if (!outcomes.length) outcomes.push(summary.unit_count ? '没有待整理项' : '未发现整理单元');
  }
  return <span className="nfc-organizer-scan-receipt" aria-label="扫描结果摘要">
    {outcomes.map(text => <span key={text}>{text}</span>)}
  </span>;
}

/** Keep the final observed body in the shrinking track, including when the server clears scan_progress. */
export function MediaOrganizerScanProgress({ preview, reconnecting, updatedAt }: {
  preview: MediaBatchPreview;
  reconnecting: boolean;
  updatedAt: number;
}) {
  const { status, started_at: startedAt } = preview;
  const lastLive = useRef<MediaBatchPreview>();
  const complete = status === 'completed' && Boolean(preview.summary);
  useLayoutEffect(() => {
    if (!complete) lastLive.current = preview;
  }, [complete, preview]);
  const sample = complete ? lastLive.current : preview;
  const scan = sample?.scan_progress;
  const progress = sample?.progress;
  const running = status === 'running';
  const clockActive = (running || status === 'cancel_requested') && Boolean(startedAt);
  const [now, setNow] = useState(dayjs);
  const recovered = useRecoveryFeedback(reconnecting);
  useEffect(() => {
    if (!clockActive) return;
    setNow(dayjs());
    const timer = setInterval(() => setNow(dayjs()), 1000);
    return () => clearInterval(timer);
  }, [clockActive]);

  const elapsed = clockActive ? formatElapsed(startedAt, undefined, now) : '-';
  const lastUpdate = updatedAt || sample?.heartbeat_at;
  const feedback = lastUpdate ? dayjs(lastUpdate) : undefined;
  const connection = reconnecting ? 'reconnecting' : recovered ? 'recovered' : 'live';
  const generating = scan?.phase === 'semantic' || scan?.phase === 'luolcy' || scan?.phase === 'writing';
  const traversing = scan?.phase === 'attachments' || scan?.phase === 'semantic' || scan?.phase === 'luolcy';
  const directory = traversing ? scan?.directory : undefined;
  const scannedUnits = progress && (generating || progress.total > 0 || progress.current > 0) ? progress : undefined;
  const findings = scan ? [
    ['待整理', scan.ready_count - scan.recycle_count], ['冲突', scan.blocked_count],
    ['待确认归属', scan.needs_assignment_count], ['已整理', scan.already_organized_count], ['待回收', scan.recycle_count],
  ] as const : [];
  const displayedFindings = findings.filter(([, count]) => count > 0);

  return <section className="nfc-organizer-scan" data-status={status} data-complete={complete || undefined} aria-label="目录扫描进度">
    <div className="nfc-organizer-scan-head">
      <div className="nfc-organizer-scan-state" role="status">
        <span className="nfc-organizer-scan-icon"><ConsoleIcon name={complete ? 'check-circle' : status === 'queued' ? 'clock' : 'file-search'} size={17} /></span>
        <strong>{statusLabels[status]}</strong>
      </div>
      {complete && preview.summary ? <ScanReceipt summary={preview.summary} /> : elapsed !== '-' &&
        <div className="nfc-organizer-scan-timing"><span>已用时 <strong>{elapsed}</strong></span></div>}
    </div>
    <div className="nfc-organizer-scan-fold" aria-hidden={complete || undefined}><div>
      {sample && <div className="nfc-organizer-scan-content">
        {directory && <div className="nfc-organizer-scan-path">
          <span>当前目录</span><code title={directory}>{relativePathLabel(directory, sample.selection)}</code>
        </div>}
        {(scannedUnits || generating) && <dl className="nfc-organizer-scan-counts">
          {scannedUnits && <div><dt>已扫描单元</dt><dd>{numberFormat.format(scannedUnits.current)}
            {scannedUnits.total > 0 && ` / ${numberFormat.format(scannedUnits.total)}`}</dd></div>}
          {generating && scan && <div><dt>已统计文件</dt><dd>{numberFormat.format(scan.files_count)}</dd></div>}
        </dl>}
        {displayedFindings.length > 0 && <dl className="nfc-organizer-scan-findings">
          {displayedFindings.map(([name, count]) => <div key={name}><dt>{name}</dt><dd>{numberFormat.format(count)}</dd></div>)}
        </dl>}
        {(scan || sample.status === 'running' || reconnecting) && <div className="nfc-organizer-scan-connection" data-connection={connection}>
          {scan && <span>{phaseLabels[scan.phase]}{traversing && ` · 本阶段已访问目录 ${numberFormat.format(scan.directories_scanned)}`}</span>}
          <span role={complete ? undefined : 'status'}>
            <ConsoleIcon name={reconnecting ? 'wifi-off' : recovered ? 'check-circle' : 'wifi'} size={13} />
            {reconnecting ? '正在重新连接' : recovered ? '连接已恢复' : '数据已更新'}
            {feedback?.isValid() && <time dateTime={feedback.toISOString()} aria-label="最近更新">{feedback.format('HH:mm:ss')}</time>}
          </span>
        </div>}
      </div>}
    </div></div>
  </section>;
}
