import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeftRight, CheckCircle2, ChevronRight, Clock3, FolderClosed, History, Images, ListChecks, Plus, ShieldCheck,
} from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { PageHeader } from '../../components/ui/PageHeader';
import { getStructuredApiError } from '../../api/errors';
import { mediaDedupeApi, type ScanJob } from '../../api/mediaDedupe';
import { isDemo } from '../../api/request';
import { useAuth } from '../../contexts/AuthContext';
import { useTitle } from '../../hooks/useTitle';
import { formatDateTime } from '../../utils/format';
import { isSqliteId } from '../../utils/sqliteId';
import { LoadError, MediaDialog } from './MediaDialog';
import { ResultsWorkspace } from './ResultsWorkspace';
import { ScanDialog } from './ScanDialog';
import { ScanProgress, ScanSummary, statusLabels, active } from './ScanProgress';
import { useCommand } from './useCommand';

import './scan-review.css';
import './pair-review.css';

/** Completion details sit beside the scan summary, so the comparison stays in view. */
function ScanContext({ scan }: { scan: ScanJob }) {
  const [details, setDetails] = useState(false);
  return <div className="md-task">
    <div className="md-task-name">
      {scan.status === 'completed' ? <CheckCircle2 size={15} /> : <Clock3 size={15} />}
      <strong title={scan.name}>{scan.name}</strong>
      <span>{statusLabels[scan.status]}</span>
    </div>
    <div className="md-roots">
      <span title={scan.incoming}><FolderClosed size={14} /><b>{scan.incoming}</b></span>
      {scan.mode === 'compare' && <><ArrowLeftRight size={14} />
        <span title={scan.library}><ShieldCheck size={14} /><b>{scan.library}</b></span></>}
    </div>
    {scan.skipped > 0 && <span className="mds-skips">已跳过 {scan.skipped.toLocaleString()} 个文件</span>}
    {scan.status === 'completed' && <>
      <button className="mds-review-link" onClick={() => setDetails(true)} aria-haspopup="dialog">
        <ListChecks size={15} />扫描详情<ChevronRight size={14} />
      </button>
      <MediaDialog open={details} title="扫描详情" onClose={() => setDetails(false)}>
        <ScanSummary scan={scan} />
      </MediaDialog>
    </>}
  </div>;
}

export function MediaDedupePage() {
  useTitle('智能媒体去重');
  const { user } = useAuth();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const [panel, setPanel] = useState<'new' | 'history' | null>(null);
  const start = useCommand();
  const root = ['mediaDedupe', user?.id] as const;
  const historyKey = [...root, 'history'];
  const history = useQuery({
    queryKey: historyKey,
    queryFn: mediaDedupeApi.list,
    refetchInterval: panel === 'history' ? 5000 : false,
  });
  const jobs = history.data?.items ?? [];
  const scanId = params.get('scan') || jobs[0]?.id;
  const current = useQuery({
    queryKey: [...root, 'scan', scanId],
    queryFn: () => mediaDedupeApi.scan(scanId!),
    enabled: Boolean(scanId && isSqliteId(scanId)),
    initialData: () => jobs.find(row => row.id === scanId),
    retry: (count, error) => count < 1 && getStructuredApiError(error).status !== 404,
    refetchInterval: q => q.state.data && active(q.state.data.status) ? 1500 : false,
  });
  // A refreshed demo loses its in-memory scans. A missing NAS record must stay visible as an error.
  const expiredDemo = isDemo() && params.has('scan') && current.isError &&
    getStructuredApiError(current.error).status === 404 && Boolean(jobs[0] && jobs[0].id !== scanId);
  useEffect(() => {
    if (!expiredDemo) return;
    const next = new URLSearchParams(params);
    next.delete('scan');
    setParams(next, { replace: true });
  }, [expiredDemo, params, setParams]);
  const scan = current.data?.id === scanId ? current.data : undefined;
  function select(id: string) {
    setParams({ scan: id }, { replace: true });
    setPanel(null);
    document.querySelector('#main-content')?.scrollTo({ top: 0 });
  }
  function updateJob(job: ScanJob) {
    client.setQueryData([...root, 'scan', job.id], job);
    void client.invalidateQueries({ queryKey: historyKey });
    void client.invalidateQueries({ queryKey: ['tasksList'] });
  }
  function openNew() {
    start.reset();
    setPanel('new');
  }
  return <div className="md-review-page">
    <PageHeader title="智能媒体去重" actions={<>
      <ConsoleButton data-action="history" aria-label="扫描记录" leadingIcon={<History size={16} />}
        onClick={() => { setPanel('history'); void history.refetch(); }}>扫描记录</ConsoleButton>
      <ConsoleButton data-action="new" variant="primary" leadingIcon={<Plus size={17} />} onClick={openNew}>
        新建扫描
      </ConsoleButton>
    </>} />
    {scanId && !isSqliteId(scanId) ? <div className="md-empty" role="alert">扫描链接无效，请从扫描记录重新选择。</div> :
      current.isError && !expiredDemo ? <LoadError error={current.error} retry={current.refetch} /> :
      !scanId && history.isError ? <LoadError error={history.error} retry={history.refetch} /> :
      scan ? <>
        <ScanContext key={scan.id} scan={scan} />
        {scan.status === 'completed' ? <ResultsWorkspace key={scan.id} scan={scan} onRescan={openNew} /> :
          <ScanProgress key={scan.id} scan={scan} onChange={updateJob} />}
      </> : expiredDemo || history.isPending || (scanId && current.isPending) ?
        <div className="md-empty" role="status">正在读取扫描记录…</div> :
        <section className="md-blank">
          <Images size={29} /><h3>还没有媒体扫描记录</h3>
          <p>选择目录，按内容查找重复或相似的图片、视频和实况照片。</p>
          <ConsoleButton variant="primary" onClick={openNew}>新建媒体扫描</ConsoleButton>
        </section>}
    <ScanDialog open={panel === 'new'} previous={scan} busy={start.busy} error={start.error}
      onClose={() => setPanel(null)} onStart={values => start.run(async () => {
        const job = await mediaDedupeApi.start(values);
        updateJob(job);
        select(job.id);
      })} />
    <MediaDialog open={panel === 'history'} title="扫描记录" onClose={() => setPanel(null)}>
      <div className="md-modal-body">
        {history.isError ? <LoadError error={history.error} retry={history.refetch} /> :
          jobs.length === 0 ? <p className="md-empty">{history.isPending ? '正在读取扫描记录…' : '还没有扫描记录'}</p> :
            jobs.map(job => <button className="md-history" key={job.id} onClick={() => select(job.id)}>
              <span className="md-history-icon"><History size={19} /></span>
              <span><strong>{job.name}</strong>
                <small>{job.incoming}{job.mode === 'compare' && ' ↔ ' + job.library}</small>
                <small>{formatDateTime(job.created_at)}</small></span>
              <em>{statusLabels[job.status]}</em><ChevronRight size={16} />
            </button>)}
      </div>
    </MediaDialog>
  </div>;
}
