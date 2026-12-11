import { Link } from 'react-router-dom';

import type { TaskProgress } from '../../types/task';

const indexCopy = {
  missing: { title: '此目录还未建立索引', detail: '建立索引后会自动生成预览，供你确认本次文件操作。', tone: 'warning' },
  stale: { title: '此目录的索引需要刷新', detail: '刷新索引后会自动生成预览，供你确认本次文件操作。', tone: 'warning' },
  running: { title: '正在建立文件索引', detail: '完成后自动生成工作流预览。', tone: 'progress' },
  ready: { title: '索引已完成', detail: '下方是根据最新索引生成的执行预览。', tone: 'success' },
  failed: { title: '索引未完成', detail: '恢复访问后可重新索引。', tone: 'warning' },
  unavailable: { title: '暂时无法获取索引进度', detail: '可以重新读取任务状态。', tone: 'warning' },
} as const;

const utilityCopy = {
  missing: { title: '原索引根已失效', detail: '确认使用当前选中的目录作为本次范围。建立索引后会自动生成折叠预览。' },
  running: { title: '正在建立文件索引', detail: '完成后自动生成折叠预览。' },
  ready: { title: '索引已完成', detail: '已自动生成本次目录的折叠预览。' },
  failed: { title: '索引未完成', detail: '暂时无法读取目录。恢复访问后可重试索引。' },
} as const;

/** Render index preparation inside the existing run drawer, before any file-operation preview. */
export function WorkflowRunIndexCard({ phase, indexDirectory, jobId, progress, waiting, detail, utilityRecovery }: {
  phase: keyof typeof indexCopy;
  indexDirectory: string;
  jobId?: string;
  progress?: TaskProgress;
  waiting?: boolean;
  detail?: string;
  utilityRecovery?: boolean;
}) {
  const copy = { ...indexCopy[phase], ...(utilityRecovery && phase in utilityCopy
    ? utilityCopy[phase as keyof typeof utilityCopy] : {}) };
  const percent = progress?.total && progress.percent !== null ? progress.percent : undefined;
  return <section className="nfc-workflow-index-card" aria-label="工作流索引准备">
    <div className="nfc-workflow-index-banner" data-tone={copy.tone}
      role={phase === 'failed' || phase === 'unavailable' ? 'alert' : 'status'}>
      <strong>{copy.title}</strong><p>{detail || copy.detail}</p>
    </div>
    {phase === 'running' && <div className="nfc-workflow-index-meter">
      <div><strong>索引进度</strong><span>{waiting ? '等待 Worker' : percent === undefined ? '正在扫描' : percent + '%'}</span></div>
      <progress aria-label="索引进度" max={100} value={percent} />
      <p>已扫描 {(progress?.current ?? 0).toLocaleString()} 项</p>
    </div>}
    {phase !== 'ready' && <div className="nfc-workflow-index-scope">
      <span>索引范围</span><code>{indexDirectory}</code>
    </div>}
    {jobId && phase !== 'ready' && !(utilityRecovery && phase === 'failed') ? <div className="nfc-workflow-index-note">
      <Link to={'/tasks?' + new URLSearchParams({ task: jobId })}>查看索引任务 #{jobId}</Link>
    </div> : (phase === 'missing' || phase === 'stale') && <div className="nfc-workflow-index-note">
      {utilityRecovery ? '本次只扫描所选目录。' : '索引会记录文件信息，文件内容和时间保持不变。'}
    </div>}
  </section>;
}
