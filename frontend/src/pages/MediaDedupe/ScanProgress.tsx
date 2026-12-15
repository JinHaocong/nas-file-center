import { Check, Circle, CircleDot, CopyCheck, Fingerprint, FolderClosed, Pause, Play, ShieldCheck } from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { mediaDedupeApi, type ScanAction, type ScanJob } from '../../api/mediaDedupe';
import { useCommand } from './useCommand';

export const statusLabels: Record<ScanJob['status'], string> = {
  queued: '排队中', running: '扫描中', paused: '已暂停', cancel_requested: '正在取消',
  completed: '已完成', cancelled: '已取消', failed: '扫描失败',
};

export function active(status: ScanJob['status']) {
  return ['queued', 'running', 'paused', 'cancel_requested'].includes(status);
}

const stageLabels = ['读取目录', '计算指纹', '逐对比对', '完成'] as const;

/** File and candidate counters are independent, so a finished fingerprint pass cannot complete a scan. */
function PassCounts({ label, unit, total, current, cached, action, pending = false, skipped = 0 }: {
  label: string; unit: string; total?: number; current?: number; cached?: number; action: string;
  pending?: boolean; skipped?: number;
}) {
  const recorded = current !== undefined && total !== undefined && cached !== undefined;
  const analyzed = recorded ? Math.max(0, current - cached - skipped) : 0;
  return <section className="mds-pass-counts">
    <div>{unit === '对' ? <CopyCheck size={17} /> : <Fingerprint size={17} />}
      <strong>{label}</strong>
      <span>{pending ? '待开始' : recorded ? current.toLocaleString() + ' ' + unit : '未记录'}</span>
    </div>
    {!pending && recorded && <>
      <div className="mds-cache-track" aria-hidden="true">
        <i style={{ width: (total ? cached / total * 100 : 0) + '%' }} />
        <i style={{ width: (total ? analyzed / total * 100 : 0) + '%' }} />
      </div>
      <div className="mds-pass-keys">
        <span>复用 <b>{cached.toLocaleString()}</b></span>
        <span>{action} <b>{analyzed.toLocaleString()}</b></span>
        {skipped > 0 && <span>跳过 <b>{skipped.toLocaleString()}</b></span>}
      </div>
    </>}
  </section>;
}

/** Older reports only have a total, so do not infer why those files were skipped. */
function skipReasons({ unpaired, unreadable }: ScanJob['progress']) {
  const reasons = [];
  if (unpaired) reasons.push(unpaired.toLocaleString() + ' 个文件的实况配对待确认');
  if (unreadable) reasons.push(unreadable.toLocaleString() + ' 个文件无法读取或已变更');
  return reasons.length ? reasons.join('，') + '。' : '';
}

/** Show the source of each reuse decision alongside its separate workload. */
export function ScanSummary({ scan }: { scan: ScanJob }) {
  const { progress, skipped } = scan;
  const skippedReasons = skipReasons(progress);
  return <div className="md-modal-body mds-complete-body">
    <div className="mds-complete-title">
      <h3>{scan.name}</h3>
      <div className="mds-complete-root"><FolderClosed size={14} /><span>{scan.incoming}</span></div>
      {scan.mode === 'compare' && <div className="mds-complete-root"><ShieldCheck size={14} /><span>{scan.library}</span></div>}
    </div>
    <div className="mds-complete-stats">
      <PassCounts label="文件指纹" unit="个" total={progress.total} current={progress.current} cached={progress.cached} action="新分析" skipped={progress.unreadable} />
      <PassCounts label="候选比对" unit="对" total={progress.pair_total} current={progress.pair_current} cached={progress.pair_cached} action="新比对" />
    </div>
    {skipped > 0 && <div className="md-note is-warn">
      <ShieldCheck size={17} />
      <span>已跳过 {skipped.toLocaleString()} 个文件。{skippedReasons}文件均留在原处。</span>
    </div>}
    <div className="mds-explanation">
      <section><h3>哪些结果可以复用？</h3>
        <p>复扫先检查文件身份和内容变化。两份文件和比对规则都未变化时，才复用这对文件的结果。</p>
      </section>
      {scan.kind !== 'image' && <section><h3>视频如何加速？</h3>
        <p>音视频合并采样，按负载限制并发。完整 SHA-256 一致的视频可共享解码。
          {progress.shared_decodes ? '本次 ' + progress.shared_decodes.toLocaleString() + ' 个视频复用了解码结果。' : ''}</p>
      </section>}
      <section><h3>如何判断相似？</h3>
        <p>所有版本都参与候选筛选。即使两个版本都与第三个版本相似，也要直接比对它们才能判定。</p>
      </section>
    </div>
  </div>;
}

/** Report candidate work separately so finishing all file hashes cannot finish the scan. */
export function ScanProgress({ scan, onChange }: { scan: ScanJob; onChange: (scan: ScanJob) => void }) {
  const command = useCommand();
  const { status, progress } = scan;
  const paused = status === 'paused';
  const pending = active(status);
  const matching = progress.phase === 'matching' || progress.phase === 'completed';
  const reading = ['pairing', 'inventory', 'read'].includes(progress.phase);
  const finishing = progress.phase === 'completed';
  const stage = reading ? 0 : finishing ? 3 : matching ? 2 : 1;
  const current = matching ? progress.pair_current : progress.current;
  const total = matching ? progress.pair_total : progress.total;
  const percent = !reading && current !== undefined && total !== undefined && total > 0
    ? Math.min(100, Math.trunc(current * 100 / total)) : undefined;
  const phase = finishing ? '正在保存扫描结果' : reading ? '正在读取目录与实况配对信息' : matching ? '正在逐对比对候选素材' : '正在计算媒体指纹';
  const title = paused ? '已暂停扫描' : status === 'running' ? phase : statusLabels[status];
  const control = (action: ScanAction) => command.run(async () => {
    onChange(await mediaDedupeApi.control(scan.id, action));
  });
  const showProgress = paused || status === 'running';
  return <section className="md-running mds-progress-view" aria-busy={command.busy || undefined}>
    {showProgress && <ol className="mds-steps" aria-label="扫描阶段">
      {stageLabels.map((label, index) => <li key={label}
        aria-current={index === stage ? 'step' : undefined} data-done={index < stage}>
        {index < stage ? <span className="mds-done"><Check size={12} /></span>
          : index === stage ? <CircleDot size={17} /> : <Circle size={16} />}
        {label}
      </li>)}
    </ol>}
    <div className="md-run-top">
      <div>
        <h2>{title}</h2>
        <p>{scan.error || (paused ? '恢复后将从当前进度继续。' : !pending ? '可从扫描记录查看其他任务，或新建扫描。'
          : !showProgress || reading ? '你可以离开页面，稍后从扫描记录查看进度。'
          : matching ? '逐对核对画面。视频还会核对时间轴和有效音轨。' : '先核实文件是否变化，再复用有效指纹。')}</p>
      </div>
      {showProgress && percent !== undefined && <strong>{percent}%</strong>}
    </div>
    {showProgress && <>
      <progress aria-label={stageLabels[stage] + '进度'} max={100} value={percent} />
      {!reading && <>
        <div className="mds-progress-caption">
          {current !== undefined && total !== undefined && <span>{matching ? '已比对' : '已检查'}{' '}
            <b>{current.toLocaleString()}</b> / {total.toLocaleString()} {matching ? '对候选' : '个文件'}</span>}
          <span>{matching ? '指纹计算完成' : '完成后开始逐对比对'}</span>
        </div>
        <div className="mds-progress-metrics">
          <PassCounts label="文件指纹" unit="个" total={progress.total} current={progress.current}
            cached={progress.cached} skipped={progress.unreadable} action="新分析" />
          <PassCounts label="候选比对" unit="对" total={progress.pair_total} current={progress.pair_current}
            cached={progress.pair_cached} action="新比对" pending={!matching} />
        </div>
      </>}
    </>}
    {command.error && <p className="md-note is-warn" role="alert">{command.error}</p>}
    {pending && status !== 'cancel_requested' && <div className="md-dialog-foot">
      {showProgress && <span className="mds-progress-tip">离开页面后，仍可从扫描记录查看进度。</span>}
      <ConsoleButton disabled={command.busy} onClick={() => control('cancel')}>取消扫描</ConsoleButton>
      {(paused || status === 'running') && <ConsoleButton variant="primary" disabled={command.busy}
        onClick={() => control(paused ? 'resume' : 'pause')}
        leadingIcon={paused ? <Play size={15} /> : <Pause size={15} />}>
        {paused ? '继续扫描' : '暂停扫描'}
      </ConsoleButton>}
    </div>}
  </section>;
}
