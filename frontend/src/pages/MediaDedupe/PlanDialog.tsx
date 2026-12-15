import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Clock3, FileCheck2, ListChecks, ShieldCheck, Trash2 } from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ReviewThumbnail } from '../../components/ui/MediaThumbnail';
import { mediaDedupeApi as api, type Destination, type Group, type Plan, type ScanJob } from '../../api/mediaDedupe';
import { isDemo } from '../../api/request';
import { useAuth } from '../../contexts/AuthContext';
import { LoadError, MediaDialog } from './MediaDialog';
import { destinations, entryLabel, mediaBytes, planSummary } from './reviewModel';
import { useCommand } from './useCommand';

function isRunning(status?: Plan['status']) {
  return status === 'queued' || status === 'running';
}

/** Keep monitoring the Worker if the dialog closes. Refresh decisions when it finishes. */
export function useCurrentPlan(id: string, open: boolean) {
  const client = useQueryClient();
  const { user } = useAuth();
  const planKey = ['mediaDedupe', user?.id, 'plan', id];
  const status = useQuery({
    queryKey: planKey,
    queryFn: () => api.plan(id),
    refetchInterval: q => isRunning(q.state.data?.status) ? 1200 : false,
  });
  const selection = useQuery({
    queryKey: ['mediaDedupe', user?.id, 'selection', id],
    queryFn: () => api.selection(id),
    enabled: open && !isRunning(status.data?.status),
  });
  const previous = useRef<Plan['status']>();
  const { refetch } = status;
  useEffect(() => { if (open) void refetch(); }, [open, refetch]);
  useEffect(() => {
    const current = status.data?.status;
    if (current && current !== previous.current && ['completed', 'failed', 'uncertain'].includes(current)) {
      void client.invalidateQueries({ queryKey: ['mediaDedupe', user?.id, 'results', id] });
      void client.invalidateQueries({ queryKey: ['tasksList'] });
    }
    previous.current = current;
  }, [client, id, user?.id, status.data?.status]);

  async function update(next: Plan) {
    await client.cancelQueries({ queryKey: planKey });
    client.setQueryData(planKey, next);
    if (!isRunning(next.status)) await selection.refetch();
  }
  return { ...status, selection, update };
}

interface PlanProps {
  scan: ScanJob;
  state: ReturnType<typeof useCurrentPlan>;
  open: boolean;
  resetting: boolean;
  resetError?: string;
  reopen: (group: Group) => void;
  onClose: (record: boolean) => void;
  onRescan?: () => void;
}

function PlanProgress({ plan }: { plan: Plan }) {
  const completed = plan.status === 'completed';
  const running = isRunning(plan.status);
  return <div className="md-receipt" role="status">
    {completed ? <CheckCircle2 size={34} /> : <Clock3 size={34} />}
    <h3>{running ? '正在处理回收计划' : completed && plan.destination
      ? '已移入' + destinations[plan.destination] : plan.status === 'uncertain' ? '回收结果待核对' : '执行未完成'}</h3>
    <p>{running || completed ? '共 ' : '已确认处理 '}{plan.count} 个文件，合计 {mediaBytes(plan.bytes)}</p>
    {plan.error && <p className="md-note is-warn" role="alert">{plan.error}</p>}
    {isDemo() && completed ? <small>演示记录仅在当前页面生效</small> :
      plan.job_id && <Link to={'/tasks?task=' + encodeURIComponent(plan.job_id)}>查看执行任务 #{plan.job_id}</Link>}
  </div>;
}

export function PlanDialog({ state, open, scan, reopen, onClose, onRescan, resetting, resetError }: PlanProps) {
  const command = useCommand();
  const [destination, setDestination] = useState<Destination>('zspace');
  const [consent, setConsent] = useState('');
  const { data: plan, selection } = state;
  const summary = useMemo(() => open && selection.data ? planSummary(selection.data) : undefined,
    [open, selection.data]);
  const count = summary?.count ?? 0;
  const busy = resetting || command.busy;
  const running = isRunning(plan?.status);
  const draft = plan?.status === 'draft';
  const frozen = plan?.status === 'frozen';
  const completed = plan?.status === 'completed' && !count;
  const failure = plan?.status === 'failed' || plan?.status === 'uncertain';
  const report = running || completed || plan?.status === 'uncertain' || (failure && !count);
  const title = running ? '执行回收' : completed ? '处理完成' : report ? '处理回执' :
    frozen ? '确认执行回收' : draft ? '冻结与校验' : '待处理计划';
  const invalid = !summary?.valid || ((draft || frozen) &&
    (!plan.id || summary.count !== plan.count || summary.bytes !== plan.bytes));
  const blocked = destination === 'zspace' && !plan?.zspace_available;
  const stale = command.errorCode === 'MEDIA_DEDUPE_STALE' || Boolean(command.error?.includes('请重新扫描'));
  const pending = state.isFetching || selection.isFetching || state.isError || selection.isError;
  const canExecute = !blocked && frozen && Boolean(plan.id) && consent === plan.id && scan.execution_enabled;
  const close = () => { command.reset(); setConsent(''); setDestination('zspace'); onClose(Boolean(completed)); };

  function submit(recheck = false) {
    if (busy || pending || report || invalid || stale || !count || !plan) return;
    if (recheck ? !frozen : frozen && !canExecute) return;
    setConsent('');
    command.run(async () => {
      try {
        const result = recheck ? await api.recheck(scan.id, plan.id)
          : frozen ? await api.execute(scan.id, plan.id, destination)
          : draft ? await api.freeze(scan.id, plan.id) : await api.draft(scan.id);
        await state.update(result);
      } catch (error) {
        // A dropped response can still mean the Worker accepted the request.
        await Promise.all([state.refetch(), selection.refetch()]);
        throw error;
      }
    });
  }

  const error = command.error || resetError;
  const feedback = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) feedback.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);
  return <MediaDialog open={open} title={title} onClose={close} busy={busy}>
    <div className="md-modal-body">
      {state.isError ? <LoadError error={state.error} retry={state.refetch} /> :
        selection.isError && !running ? <LoadError error={selection.error} retry={selection.refetch} /> :
        plan && report ? <PlanProgress plan={plan} /> :
        !summary || !plan ? <div className="md-empty" role="status">正在读取计划…</div> :
        <>
          {failure && <PlanProgress plan={plan} />}
          {invalid && <p className="md-note is-warn" role="alert">清单与复核记录不一致，请关闭后重新核对。</p>}
          {count ? <>
            <div className="md-plan-total">
              <span>待回收 <b>{count} 个文件</b></span><span>合计 <b>{mediaBytes(summary.bytes)}</b></span>
            </div>
            {summary.rows.map(({ group, entry, keep, pair }) =>
              <div className="md-confirm-row" key={group.id + ':' + entry.id}>
                <span className="md-thumb"><ReviewThumbnail url={entry.thumbnail_url} /></span>
                <div>
                  <strong title={entry.motion_name ?? entry.name}>{entryLabel(entry)}</strong>
                  <small>{entry.folder}</small>
                  <span title={keep.path}><ShieldCheck size={13} />保留 {entryLabel(keep)}</span>
                  {group.pairs && pair.visual !== null && <small>
                    {pair.level === 'exact' ? '完整 SHA-256 一致' :
                      '直接比对 · ' + (pair.visual * 100).toFixed(1) + '% · 手动选择'}
                  </small>}
                </div>
                <b>{mediaBytes(entry.size)}</b>
                {!draft && !frozen && <button aria-label={'重新复核 ' + group.label} disabled={busy || pending}
                  onClick={() => reopen(group)}>重选</button>}
              </div>)}
            {summary.hasRemainingPair && !error && <p className="pair-remaining-copy">
              执行后，其余{summary.rows.length === 1 && summary.rows[0].group.versions.length === 3 ? '两个' : '匹配的'}版本仍可在本次扫描中继续复核。
            </p>}
            {!draft && !frozen && !stale && <div className="md-note">
              <FileCheck2 size={17} />生成草稿后，执行前会冻结清单并校验每个文件。
            </div>}
            {draft && !stale && <div className="md-note">
              <ShieldCheck size={17} />计划草稿已生成。冻结后将逐项检查保留文件和待回收文件。
            </div>}
            {frozen && !invalid && !stale && <>
              <div className={'md-note' + (!plan.zspace_available ? ' is-warn' : '')}>
                <ShieldCheck size={17} />{!plan.zspace_available ? <>
                  <span>极空间回收站暂不可用。请检查网络和授权后重新校验。</span>
                  <ConsoleButton size="sm" disabled={busy || pending} onClick={() => submit(true)}>
                    重新校验
                  </ConsoleButton>
                </> :
                  '校验通过，保留版本和待回收文件均与复核时一致。'}
              </div>
              <div className="md-route">
                <span>本次去向</span>
                {(['zspace', 'quarantine'] as const).map(route => <button key={route}
                  aria-pressed={route === destination} disabled={busy || (route === 'zspace' && !plan.zspace_available)}
                  onClick={() => { setConsent(''); setDestination(route); }}>{destinations[route]}</button>)}
              </div>
              {scan.execution_enabled ?
                <label className="md-consent">
                  <input type="checkbox" checked={consent === plan.id} disabled={blocked || busy || pending}
                    onChange={event => setConsent(event.target.checked ? plan.id : '')} />
                  我已核对保留版本，确认将 {count} 个文件移入{destinations[destination]}
                </label> : <p role="alert" className="md-note is-warn">当前未启用文件修改权限，无法执行回收。</p>}
            </>}
          </> : !invalid && <div className="md-empty"><ListChecks size={22} />
            <strong>还没有待处理文件</strong><p>在对比页选择待回收的版本，再加入计划。</p>
          </div>}
        </>}
      {error && <p ref={feedback} className="md-note is-warn" role="alert">{error}</p>}
    </div>
    <footer className="md-dialog-foot">
      <ConsoleButton variant={completed ? 'primary' : 'secondary'} disabled={busy} onClick={close}>
        {completed ? '查看处理记录' : report ? '关闭' : count ? '取消' : '返回复核'}
      </ConsoleButton>
      {stale && onRescan && !report && <ConsoleButton variant="primary" disabled={busy}
        onClick={() => { close(); onRescan(); }}>重新扫描</ConsoleButton>}
      {count > 0 && !report && !stale && <ConsoleButton variant={frozen ? 'danger' : 'primary'}
        leadingIcon={frozen ? <Trash2 size={16} /> : undefined} loading={command.busy}
        disabled={busy || pending || invalid || (frozen && !canExecute)} onClick={() => submit()}>
        {draft ? '冻结并校验' : frozen ? '确认执行' : '生成计划草稿'}
      </ConsoleButton>}
    </footer>
  </MediaDialog>;
}
