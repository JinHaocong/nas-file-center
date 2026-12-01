import { useEffect, useRef, useState } from 'react';
import dayjs from 'dayjs';

import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { relativePathLabel } from '../../components/ui/PathPrefixDisclosure';

import type { MediaBatchPreview, MediaBatchScanProgress } from '../../api/mediaOrganizerBatch';

import { formatElapsed } from '../../utils/format';
import type { TaskStatus } from '../../types/task';

const phaseLabels = {
  preparing: '准备扫描目录',
  attachments: '检查可回收附带文件',
  semantic: '扫描非 Luolcy 目录',
  luolcy: '扫描 Luolcy 目录',
  writing: '写入预览报告',
} satisfies Record<MediaBatchScanProgress['phase'], string>;

const statusLabels = {
  queued: '等待扫描 · 已加入队列',
  running: '正在扫描目录',
  paused: '扫描已暂停',
  cancel_requested: '正在取消扫描',
  completed: '目录扫描完成',
  cancelled: '目录扫描已取消',
  failed: '目录扫描失败',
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

/** 展示目录预览的实际阶段与累计数量，并只在任务运行时更新耗时。 */
export function MediaOrganizerScanProgress({ preview, reconnecting, updatedAt }: {
  preview: MediaBatchPreview;
  reconnecting: boolean;
  updatedAt: number;
}) {
  const { status, scan_progress: scan, progress, started_at: startedAt, heartbeat_at: heartbeatAt } = preview;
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

  const label = running && scan ? phaseLabels[scan.phase] ?? statusLabels.running : statusLabels[status];
  const elapsed = clockActive ? formatElapsed(startedAt, undefined, now) : '-';
  const lastUpdate = updatedAt || heartbeatAt;
  const feedback = lastUpdate ? dayjs(lastUpdate) : undefined;
  const connection = reconnecting ? 'reconnecting' : recovered ? 'recovered' : 'live';
  const showConnection = running || reconnecting;
  const generating = scan?.phase === 'semantic' || scan?.phase === 'luolcy' || scan?.phase === 'writing';
  const traversing = scan?.phase === 'attachments' || scan?.phase === 'semantic' || scan?.phase === 'luolcy';
  const directory = traversing ? scan?.directory : undefined;
  const metrics: Array<[string, number]> = [];
  if (scan && scan.phase !== 'preparing') {
    if (traversing) metrics.push(['本阶段已访问目录', scan.directories_scanned]);
    if (generating) metrics.push(['已统计文件', scan.files_count]);
    // 预览把可回收附带文件也计入 ready，展示时独立计数。
    const findings: Array<[string, number]> = [
      ['待整理', scan.ready_count - scan.recycle_count], ['冲突', scan.blocked_count],
      ['待确认归属', scan.needs_assignment_count], ['已整理', scan.already_organized_count],
      ['待回收', scan.recycle_count],
    ];
    metrics.push(...findings.filter(([, count]) => count > 0));
  }
  const showUnits = generating || progress.total > 0 || progress.current > 0;

  return <div className="nfc-organizer-scan" data-status={status}>
    <div className="nfc-organizer-scan-head">
      <div className="nfc-organizer-scan-state" role="status">
        <span className="nfc-organizer-scan-icon"><ConsoleIcon name={status === 'queued' ? 'clock' : 'file-search'} size={17} /></span>
        <strong>{label}</strong>
      </div>
      {elapsed !== '-' && <div className="nfc-organizer-scan-timing"><span>已用时 <strong>{elapsed}</strong></span></div>}
    </div>
    {showConnection && <div className="nfc-organizer-scan-connection" data-connection={connection}>
      <span role="status">
        <ConsoleIcon name={reconnecting ? 'wifi-off' : recovered ? 'check-circle' : 'wifi'} size={14} />
        {reconnecting ? '正在重新连接' : recovered ? '连接已恢复' : '数据已更新'}
      </span>
      {feedback?.isValid() && <span>最近更新 <time dateTime={feedback.toISOString()}>{feedback.format('HH:mm:ss')}</time></span>}
    </div>}
    {directory && <div className="nfc-organizer-scan-path">
      <span>当前目录</span><code title={directory}>{relativePathLabel(directory, preview.selection)}</code>
    </div>}
    {(metrics.length > 0 || showUnits) && <dl className="nfc-organizer-scan-counts">
      {showUnits && <div><dt>已扫描单元</dt><dd>{numberFormat.format(progress.current)}
        {progress.total > 0 && ` / ${numberFormat.format(progress.total)}`}</dd></div>}
      {metrics.map(([name, count]) => <div key={name}><dt>{name}</dt><dd>{numberFormat.format(count)}</dd></div>)}
    </dl>}
  </div>;
}
