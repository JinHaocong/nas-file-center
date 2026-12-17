import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { isSqliteId, sqliteIdText } from '../../utils/sqliteId';
import { OperationJournalDrawer } from './OperationJournalDrawer';
import { RenamePlanResults } from './RenamePlanResults';
import { StaleRebuildDrawer } from '../../components/plans/StaleRebuildDrawer';
import { RecyclePlanDescription } from '../../components/recycle/RecyclePlanDescription';
import { isWorkflowPlanMetadata, WorkflowPlanMetadata } from '../../types/workflow';
import { plansApi, settingsApi } from '../../api/domain';
import { mediaSortApi } from '../../api/mediaSort';
import { tasksApi } from '../../api/tasks';
import { getStructuredApiError } from '../../api/errors';
import { TaskProgress } from '../../components/tasks/TaskProgress';
import { useTitle } from '../../hooks/useTitle';
import { formatBytes, formatDateTime } from '../../utils/format';
import { validRecyclePreflight } from '../../utils/recycleState';
import type { PlanItem, PlanStatus } from '../../types';
import type { RecycleDestination } from '../../types/recycle';
import { PlanDeleteButton } from '../../components/plans/PlanDeleteButton';
import { invalidatePlanDeleteFailure, getPlanDetailRenderState, getPlanDetailView } from '../../components/plans/plan_cleanup';
import { canPlanLifecycleAction, getPlanPrimaryAction, planConfirmationSnapshot, samePlanConfirmation, type PlanConfirmationSnapshot } from '../../utils/planDetailActions';

import { PageHeader } from '../../components/ui/PageHeader';
import { DataPanel } from '../../components/ui/DataPanel';
import { ActionBar } from '../../components/ui/ActionBar';
import { ResponsiveDataView } from '../../components/ui/ResponsiveDataView';
import { ResponsiveDescriptions } from '../../components/ui/ResponsiveDescriptions';
import { CodePath } from '../../components/ui/CodePath';
import { StatusBadge } from '../../components/ui/StatusBadge';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { ConsolePagination } from '../../components/ui/ConsolePagination';
import { ConsoleConfirmDialog } from '../../components/ui/ConsoleConfirmDialog';
import { ConsoleEmpty } from '../../components/ui/ConsoleEmpty';
import { useConsoleToast } from '../../components/ui/ConsoleToast';

const lifecycleSteps = [
  { key: 'draft', label: 'Draft', caption: '预览草稿' },
  { key: 'frozen', label: 'Frozen', caption: '参数冻结' },
  { key: 'validate', label: 'Validate', caption: '实时校验' },
  { key: 'execute', label: 'Execute', caption: '任务执行' },
];

/** Explain the immediate review action using the server's lifecycle state. */
const reviewGuidance: Record<PlanStatus, string> = {
  draft: '核对下方操作范围后，冻结这份草稿。',
  frozen: '参数已冻结，可以校验文件当前状态。',
  validating: '校验进行中，请查看任务进度。',
  ready: '校验已通过，可以核对范围并确认执行。',
  stale: '文件状态已变化，请核对失效项再处理。',
  executing: '执行进行中，后台任务记录了实时进度。',
  completed: '执行已完成，可在操作日志中核对实际变更。',
  partial: '部分操作已完成，请先核对逐项结果和操作日志。',
  failed: '任务执行失败，请查看逐项结果和操作日志。',
};

const getLifecycleIndex = (status: string) => {
  if (status === 'draft') return 0;
  if (status === 'frozen' || status === 'validating') return 1;
  if (status === 'ready' || status === 'stale') return 2;
  if (['executing', 'completed', 'partial', 'failed'].includes(status)) return 3;
  return 0;
};

/** Keep lifecycle controls available while giving completed rename results the main space. */
function PlanDetailContext({ collapsed, children }: { collapsed: boolean; children: React.ReactNode }) {
  if (!collapsed) return <>{children}</>;
  return <details className="nfc-rename-plan-context">
    <summary><ConsoleIcon name="chevron-right" size={16} />计划摘要与操作</summary>
    <div>{children}</div>
  </details>;
}

export const PlanDetailPage: React.FC = () => {
  const { id: planId = '' } = useParams<{ id: string }>();
  const validPlanId = isSqliteId(planId);
  const navigate = useNavigate();
  const { state } = useLocation();

  /** Return to the previous paginated list when it was the detail opener. */
  function returnToList() {
    if (state?.fromPlanList === true) navigate(-1);
    else navigate('/plans');
  }
  const queryClient = useQueryClient();
  const toast = useConsoleToast();
  const actionInFlight = useRef(false);
  const lastHandledStageRef = useRef<number | null>(null);
  const [confirmation, setConfirmation] = useState<PlanConfirmationSnapshot | null>(null);
  useTitle(`计划详情 #${planId}`);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [journalDrawerOpen, setJournalDrawerOpen] = useState(false);
  const [rebuildDrawerOpen, setRebuildDrawerOpen] = useState(false);

  const { data: settings } = useQuery({
    queryKey: ['settings'],
    queryFn: () => settingsApi.getSettings(),
  });

  const preflight = useQuery({
    queryKey: ['planRecyclePreflight', planId],
    queryFn: () => plansApi.getRecyclePreflight(planId),
    enabled: validPlanId && confirmation?.action === 'execute' && confirmation.id === planId,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });

  const {
    data: plan,
    isLoading,
    isError,
    error,
    refetch,
    isFetching,
    dataUpdatedAt,
  } = useQuery({
    queryKey: ['planDetail', planId, page, pageSize],
    queryFn: () => plansApi.getPlanDetail(planId, page, pageSize),
    enabled: validPlanId,
    refetchInterval: (query) => query.state.data?.active_work_job_id ? 1600 : false,
  });

  const {
    data: journalData,
    isLoading: isJournalLoading,
    isError: isJournalError,
    refetch: refetchJournal,
  } = useQuery({
    queryKey: ['planOperationJournalSummary', planId],
    queryFn: () => plansApi.getOperationJournal(planId, 1, 1),
    enabled: validPlanId,
  });

  const isMediaSortPlan = plan?.kind === 'media-sort';
  const { data: stageResult } = useQuery({
    queryKey: ['mediaSortPlanStage', planId],
    queryFn: () => mediaSortApi.getPlanStage(planId),
    enabled: isMediaSortPlan,
    refetchInterval: (query) => {
      const status = query.state.data?.job?.status;
      return status === 'queued' || status === 'running' ||
        status === 'cancel_requested' ? 1300 : false;
    },
  });
  const stageJob = stageResult?.job;
  const stageActive = stageJob?.status === 'queued' || stageJob?.status === 'running' ||
    stageJob?.status === 'cancel_requested';
  const executionJobId = isMediaSortPlan ? plan?.active_work_job_id : null;
  const { data: executionTask } = useQuery({
    queryKey: ['mediaSortExecutionTask', executionJobId],
    queryFn: () => tasksApi.getTaskDetail(executionJobId!),
    enabled: Boolean(executionJobId),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === 'queued' || status === 'running' ||
        status === 'cancel_requested' ? 1600 : false;
    },
  });

  useEffect(() => {
    if (!stageJob || stageActive || lastHandledStageRef.current === stageJob.job_id) return;
    lastHandledStageRef.current = stageJob.job_id;
    void refetch();
    void queryClient.invalidateQueries({ queryKey: ['plansList'] });
  }, [stageJob?.job_id, stageJob?.status, stageActive, refetch, queryClient]);

  const undoPlanMutation = useMutation({
    mutationFn: () => plansApi.createUndoPlan(planId),
    onSuccess: (res) => {
      toast.success(`已成功创建撤销计划 #${res.id}（共 ${res.total_items} 项逆向操作）`);
      queryClient.invalidateQueries({ queryKey: ['plansList'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardSummary'] });
      navigate(`/plans/${res.id}`);
    },
    onError: (err: any) => {
      toast.error(err.message || '生成撤销计划失败');
    },
  });

  const freezeMutation = useMutation({
    mutationFn: () => plansApi.freezePlan(planId),
    onSuccess: () => {
      toast.success('计划已成功冻结，参数已不可篡改');
      refetch();
      queryClient.invalidateQueries({ queryKey: ['plansList'] });
    },
    onError: (err: any) => {
      toast.error(err.message || '冻结失败');
    },
  });

  const freezeStageMutation = useMutation({
    mutationFn: () => mediaSortApi.startPlanStage(planId, 'freeze'),
    onSuccess: data => {
      toast.success(`冻结已加入任务队列 #${data.job_id}，可查看逐项进度`);
      void queryClient.invalidateQueries({ queryKey: ['mediaSortPlanStage', planId] });
    },
    onError: (err: unknown) => toast.error(getStructuredApiError(err).message || '创建冻结任务失败'),
  });

  const validateMutation = useMutation({
    mutationFn: () => plansApi.validatePlan(planId),
    onSuccess: () => {
      toast.success('计划校验完成，状态已就绪 (Ready)');
      refetch();
      queryClient.invalidateQueries({ queryKey: ['plansList'] });
    },
    onError: (err: any) => {
      toast.error(err.message || '校验失败');
    },
  });

  const validateStageMutation = useMutation({
    mutationFn: () => mediaSortApi.startPlanStage(planId, 'validate'),
    onSuccess: data => {
      toast.success(`实时校验已加入任务队列 #${data.job_id}，可查看逐项进度`);
      void queryClient.invalidateQueries({ queryKey: ['mediaSortPlanStage', planId] });
    },
    onError: (err: unknown) => toast.error(getStructuredApiError(err).message || '创建校验任务失败'),
  });

  const executeMutation = useMutation({
    mutationFn: (destination?: RecycleDestination) => destination
      ? plansApi.executePlan(planId, destination) : plansApi.executePlan(planId),
    onSuccess: (data, destination) => {
      toast.success(`计划已加入任务队列，任务 #${data.work_job_id}`);
      refetch();
      queryClient.invalidateQueries({ queryKey: ['plansList'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardSummary'] });
      queryClient.invalidateQueries({ queryKey: ['tasksList'] });
      queryClient.invalidateQueries({ queryKey: ['recentTasks'] });
      const workJobId = sqliteIdText(data.work_job_id);
      if (destination && workJobId) navigate('/tasks?task=' + workJobId);
    },
    onError: (err: any) => {
      toast.error(err.message || '执行失败');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: () => plansApi.deletePlan(planId),
    onSuccess: () => {
      toast.success(`计划 #${planId} 已安全删除`);
      queryClient.invalidateQueries({ queryKey: ['plansList'] });
      queryClient.invalidateQueries({ queryKey: ['dashboardSummary'] });
      queryClient.invalidateQueries({ queryKey: ['scansList'] });
      returnToList();
    },
    onError: (err: any) => {
      toast.error(err.message || '删除计划失败');
      invalidatePlanDeleteFailure(queryClient, planId);
    },
  });

  const renderState = getPlanDetailRenderState({
    isLoading,
    isError,
    error,
    hasPlan: !!plan,
  });
  const view = getPlanDetailView(renderState, !!plan);

  if (view === 'loading') {
    return <div className="nfc-centered-state nfc-v2-plan-load" role="status">
      <span className="nfc-console-spinner" aria-hidden="true" />正在载入计划…
    </div>;
  }
  if (view === 'not-found' || view === 'error' || !plan) {
    const missing = view === 'not-found' || !plan && view !== 'error';
    return <div className="nfc-v2-plan-message is-error" role="alert">
      <ConsoleIcon name="info" size={20} />
      <div><strong>{missing ? '计划不存在' : '加载计划失败'}</strong>
        <p>{missing ? '未找到 ID 为 #' + planId + ' 的批处理计划' :
          error instanceof Error ? error.message : '获取计划详情失败，请检查网络或稍后重试'}</p>
      </div>
      <ConsoleButton onClick={() => {
        if (missing) returnToList(); else void refetch();
      }}>{missing ? '返回计划列表' : '重试'}</ConsoleButton>
    </div>;
  }

  const isSafeMode = !settings?.allow_mutation;
  const hasActiveJob = Boolean(plan.active_work_job_id);
  const liveTask = sqliteIdText(plan.active_work_job_id) || (stageActive ? sqliteIdText(stageJob?.job_id) : null);
  const submittedTask = sqliteIdText(executeMutation.data?.plan_id) === planId
    ? sqliteIdText(executeMutation.data?.work_job_id) : null;
  const relatedTask = liveTask || submittedTask;
  const guidance = hasActiveJob || stageActive ? '后台任务正在处理这份计划。'
    : isSafeMode && plan.status === 'ready' ? '校验已通过。当前为只读模式，可核对文件和操作日志。'
    : reviewGuidance[plan.status] || '核对计划的操作项和任务记录。';

  const journalTotal = !isJournalLoading && !isJournalError ? (journalData?.total ?? 0) : 0;
  const isWorkflowPlan = Boolean(isWorkflowPlanMetadata(plan.metadata));
  const workflowMeta = isWorkflowPlan ? (plan.metadata as WorkflowPlanMetadata) : null;
  const isDedupeWorkflowPlan = Boolean(
    workflowMeta && workflowMeta.workflow_mode === 'dedupe'
  );
  const planStorageAction =
    plan.kind === 'dedupe' && typeof plan.metadata?.storage_action === 'string'
      ? plan.metadata.storage_action
      : 'quarantine';
  const isStaleWorkflowPlan = Boolean(
    plan.status === 'stale' && isWorkflowPlan && !isDedupeWorkflowPlan
  );
  const isStaleDedupePlan = Boolean(
    plan.status === 'stale' && (isDedupeWorkflowPlan || plan.kind === 'dedupe')
  );

  const lifecycleIndex = getLifecycleIndex(plan.status);
  const showRenameResults = plan.kind === 'rename' && (hasActiveJob ||
    ['executing', 'completed', 'partial', 'failed', 'stale'].includes(plan.status));

  const pendingAction = freezeMutation.isPending || validateMutation.isPending ||
    freezeStageMutation.isPending || validateStageMutation.isPending || stageActive ||
    executeMutation.isPending || undoPlanMutation.isPending || deleteMutation.isPending;
  const actionContext = {
    // The route preserves the exact ID even when a legacy response serializes it as a JSON number.
    plan: { id: planId, status: plan.status, active_work_job_id: plan.active_work_job_id },
    allowMutation: !isSafeMode, journalTotal,
    journalReady: !isJournalLoading && !isJournalError,
    pending: pendingAction || actionInFlight.current,
  };
  const canFreeze = canPlanLifecycleAction('freeze', actionContext);
  const canValidate = canPlanLifecycleAction('validate', actionContext);
  const canExecute = canPlanLifecycleAction('execute', actionContext);
  const canUndo = canPlanLifecycleAction('undo', actionContext);
  const recoveryAction = isStaleWorkflowPlan ? 'rebuild'
    : isStaleDedupePlan ? (workflowMeta ? 'workflow' : 'scan') : undefined;
  const primaryAction = getPlanPrimaryAction(plan.status, {
    allowMutation: !isSafeMode, hasBackgroundTask: Boolean(relatedTask), recovery: recoveryAction,
  });
  const actionVariant = (action: typeof primaryAction) =>
    primaryAction === action ? 'primary' : 'secondary';
  const currentConfirmation = confirmation && !(confirmation.action === 'undo' && plan.undo_available === false)
    ? planConfirmationSnapshot(confirmation.action, actionContext) : null;
  const confirmationValid = samePlanConfirmation(confirmation, currentConfirmation);
  const executionConfirm = confirmation?.action === 'execute';
  const verdict = preflight.isSuccess && validRecyclePreflight(preflight.data) ? preflight.data : null;
  const recyclePreflight = verdict?.status !== 'not_applicable' ? verdict : null;
  const fallback = recyclePreflight?.status === 'unavailable';
  const destination = recyclePreflight ? fallback ? 'quarantine' : 'native' : undefined;
  const checkingRecycle = preflight.isFetching || preflight.isPending;
  const beginAction = (action: 'freeze' | 'validate') => {
    if (actionInFlight.current || !canPlanLifecycleAction(action, actionContext)) return;
    actionInFlight.current = true;
    if (isMediaSortPlan) {
      const mutation = action === 'freeze' ? freezeStageMutation : validateStageMutation;
      mutation.mutate(undefined, { onSettled: () => { actionInFlight.current = false; } });
    } else {
      const mutation = action === 'freeze' ? freezeMutation : validateMutation;
      mutation.mutate(undefined, { onSettled: () => { actionInFlight.current = false; } });
    }
  };
  const openConfirmation = (action: 'execute' | 'undo') => {
    if (!actionInFlight.current) setConfirmation(planConfirmationSnapshot(action, actionContext));
  };
  /** Submit only the current review and the chosen destination. */
  const submitConfirmation = async () => {
    if (!confirmation || actionInFlight.current || !confirmationValid ||
        !canPlanLifecycleAction(confirmation.action, actionContext)) {
      setConfirmation(null);
      return;
    }
    const action = confirmation.action;
    if (action === 'execute' && (checkingRecycle || !verdict)) return;
    actionInFlight.current = true;
    let close = true;
    try {
      if (action === 'execute') {
        await executeMutation.mutateAsync(destination);
      } else {
        await undoPlanMutation.mutateAsync();
      }
    } catch (error: unknown) {
      // The server can reject a choice if authorization changed after preflight.
      if (action === 'execute' && getStructuredApiError(error).status === 409) {
        close = false;
        void preflight.refetch();
      }
    } finally {
      actionInFlight.current = false;
      if (close) setConfirmation(null);
    }
  };
  const renderTarget = (item: PlanItem) => {
    if (item.target) return <div className="nfc-target-path">
      <ConsoleIcon name="arrow-right" size={16} /><CodePath value={item.target} />
    </div>;
    if (item.keep) return <div className="nfc-target-path">
      <span className="nfc-kind-badge">keep</span><CodePath value={item.keep} />
    </div>;
    return <span className="nfc-table-muted">—</span>;
  };
  const notice = (
    title: string, description: React.ReactNode,
    tone: 'info' | 'warning' | 'error' = 'info', action?: React.ReactNode,
  ) => <div className={'nfc-v2-plan-notice is-' + tone}
    role={tone === 'error' || tone === 'warning' ? 'alert' : 'note'}>
    <ConsoleIcon name={tone === 'warning' ? 'shield-check' : 'info'} size={20} />
    <div className="nfc-v2-plan-notice-body"><strong>{title}</strong>
      <div className="nfc-v2-plan-notice-description">{description}</div></div>
    {action && <div className="nfc-v2-plan-notice-actions">{action}</div>}
  </div>;

  const actions: Record<typeof primaryAction | 'undo', React.ReactNode> = {
    background: relatedTask && <Link
      className="nfc-console-button nfc-console-button-primary nfc-console-button-md nfc-plan-task-link"
      to={'/tasks?task=' + relatedTask}>
      <ConsoleIcon name="activity" size={16} /><span>查看后台任务 #{relatedTask}</span>
    </Link>,
    freeze: plan.status === 'draft' && (
      <ConsoleButton variant={actionVariant('freeze')} leadingIcon={<ConsoleIcon name="lock" size={16} />}
        onClick={() => beginAction('freeze')} disabled={!canFreeze}
        loading={freezeMutation.isPending || freezeStageMutation.isPending}>
        冻结计划 (Freeze)
      </ConsoleButton>
    ),
    validate: ['frozen', 'ready', 'partial', 'stale'].includes(plan.status) && (
      <ConsoleButton variant={actionVariant('validate')} leadingIcon={<ConsoleIcon name="check-circle" size={16} />}
        title={hasActiveJob ? '后台任务进行中，暂时不能校验' : undefined}
        disabled={!canValidate} loading={validateMutation.isPending || validateStageMutation.isPending}
        onClick={() => beginAction('validate')}>
        SHA256 实时校验 (Validate)
      </ConsoleButton>
    ),
    execute: ['ready', 'partial'].includes(plan.status) && (
      <ConsoleButton variant={actionVariant('execute')} leadingIcon={<ConsoleIcon name="play" size={16} />}
        title={isSafeMode ? '只读安全模式下无法执行' : hasActiveJob ? '后台任务进行中，暂时不能执行' : undefined}
        disabled={!canExecute} loading={executeMutation.isPending}
        onClick={() => openConfirmation('execute')}>
        执行计划 (Execute)
      </ConsoleButton>
    ),
    journal: <ConsoleButton variant={actionVariant('journal')} leadingIcon={<ConsoleIcon name="history" size={16} />}
      onClick={() => { void refetchJournal(); setJournalDrawerOpen(true); }}>
      操作日志 {journalTotal > 0 ? '(' + journalTotal + ')' : ''}
    </ConsoleButton>,
    undo: plan.undo_available !== false && ['completed', 'partial'].includes(plan.status) && journalTotal > 0 && (
      <ConsoleButton leadingIcon={<ConsoleIcon name="refresh" size={16} />}
        title={hasActiveJob ? '后台任务进行中，暂时不能撤销' : undefined}
        loading={undoPlanMutation.isPending} disabled={!canUndo}
        onClick={() => openConfirmation('undo')}>
        生成撤销计划 (Undo)
      </ConsoleButton>
    ),
    rebuild: isStaleWorkflowPlan && (
      <ConsoleButton variant={actionVariant('rebuild')} leadingIcon={<ConsoleIcon name="layers" size={16} />}
        onClick={() => setRebuildDrawerOpen(true)}>
        重建工作流计划 (Rebuild Plan)
      </ConsoleButton>
    ),
    workflow: isStaleDedupePlan && workflowMeta && (
      <ConsoleButton variant={actionVariant('workflow')} leadingIcon={<ConsoleIcon name="arrow-left" size={16} />}
        onClick={() => navigate('/workflows/' + workflowMeta.workflow_id)}>
        返回关联工作流
      </ConsoleButton>
    ),
    scan: isStaleDedupePlan && (
      <ConsoleButton variant={actionVariant('scan')} leadingIcon={<ConsoleIcon name="folder-open" size={16} />}
        onClick={() => navigate('/scans')}>前往扫描任务</ConsoleButton>
    ),
  };

  const summaryItems = [
    { label: '计划 ID', value: <span className="nfc-mono">#{planId}</span> },
    {
      label: '计划类型',
      value: (
        <div className="nfc-inline-badges">
          <span className="nfc-kind-badge">
            {plan.kind === 'undo' ? 'undo · 撤销计划' : plan.kind}
          </span>
          {(plan.metadata?.undo_of_plan_id || plan.metadata?.undo_for_plan_id) && (
            <span className="nfc-kind-badge">
              源计划 #{plan.metadata?.undo_of_plan_id || plan.metadata?.undo_for_plan_id}
            </span>
          )}
        </div>
      ),
    },
    { label: '创建时间', value: formatDateTime(plan.created_at) },
    { label: '预计变更项数', value: `${plan.expected_changes.toLocaleString()} 项`, emphasis: true },
    {
      label: '预计可释放容量',
      value: formatBytes(plan.expected_reclaim_bytes),
      emphasis: true,
    },
    {
      label: '冻结时间',
      value: plan.frozen_at ? formatDateTime(plan.frozen_at) : '未冻结',
    },
  ];

  const mobileItems = (
    <div className="nfc-mobile-record-list">
      {(plan.items || []).length === 0 ? (
        <ConsoleEmpty title="暂无计划项" description="当前计划没有可展示的操作项。" />
      ) : (
        (plan.items || []).map((item: PlanItem) => (
          <article className="nfc-plan-item-mobile-card" key={item.id || `${item.source}_${item.sequence}`}>
            <div className="nfc-mobile-record-heading">
              <div>
                <span className="nfc-mobile-record-title nfc-mono">#{item.sequence}</span>
                <span className={`nfc-operation-badge nfc-operation-${item.operation}`}>
                  {item.operation}
                </span>
              </div>
              <StatusBadge status={item.state} />
            </div>

            <div className="nfc-plan-item-paths">
              <div className="nfc-plan-item-path-row">
                <span>源路径</span>
                <CodePath value={item.source} />
              </div>
              {(item.target || item.keep) && (
                <div className="nfc-plan-item-path-row">
                  <span>{item.target ? '目标路径' : '保留副本'}</span>
                  <CodePath value={item.target || item.keep} />
                </div>
              )}
            </div>

            <div className="nfc-plan-item-meta">
              <span>
                预估容量
                <b>{item.expected_size > 0 ? formatBytes(item.expected_size) : '—'}</b>
              </span>
              <span>
                执行备注
                <b>{item.reason || '—'}</b>
              </span>
            </div>
          </article>
        ))
      )}
    </div>
  );

  return (
    <div className="nfc-operations-page nfc-plan-detail-page nfc-page-layout-detail nfc-record-workspace">
      <PageHeader title={plan.name}
        description={<div className="nfc-plan-header-meta">
          <span className="nfc-mono">计划 #{planId}</span>
          <span className="nfc-kind-badge">{plan.kind === 'rename' ? '批量重命名' : plan.kind}</span>
          <StatusBadge status={plan.status} />
        </div>}
        actions={<ActionBar compact>
          <ConsoleButton leadingIcon={<ConsoleIcon name="arrow-left" size={16} />}
            onClick={returnToList}>{showRenameResults ? '返回执行计划' : '返回列表'}</ConsoleButton>
          <ConsoleButton leadingIcon={<ConsoleIcon name="refresh" size={16} />}
            onClick={() => { void refetch(); }} loading={isFetching}>刷新</ConsoleButton>
        </ActionBar>}
      />
      {showRenameResults && <RenamePlanResults key={planId} planId={planId} running={hasActiveJob || plan.status === 'executing'}
        refreshKey={dataUpdatedAt} />}
      <PlanDetailContext collapsed={showRenameResults}>
      {plan.kind === 'media-sort' &&
        Number(plan.metadata?.skipped_conflict_count || 0) > 0 &&
        notice('媒体分类：冲突项已从执行计划中排除',
          `本计划仅包含 ${plan.expected_changes.toLocaleString()} 个可移动文件；
          预览中的 ${Number(plan.metadata?.skipped_conflict_count || 0).toLocaleString()} 项冲突已跳过，
          不会删除或移动这些冲突文件。如需处理冲突，请先检查原始目录，再重新预览。`,
          'warning')}
      {planStorageAction === 'hardlink' &&
        notice('Hardlink 计划：两个路径会共享同一个 inode',
          'Hardlink 后两个路径共享同一个 inode，未来通过任一路径写入都会修改同一份文件内容。Freeze / Validate / Worker Execute 仍会重新验证 SHA-256、身份与运行时能力。',
          'warning')}
      {planStorageAction === 'reflink' &&
        notice('Reflink 计划：独立 inode / Copy-on-Write',
          'Reflink 会创建独立 inode，并使用 Copy-on-Write（写时复制）；它不是普通完整复制。Freeze / Validate / Worker Execute 仍会重新验证 SHA-256、身份与运行时能力。')}

      <div className="nfc-lifecycle-strip" aria-label="计划生命周期">
        {lifecycleSteps.map((step, index) => {
          const stateClass =
            index < lifecycleIndex
              ? 'nfc-lifecycle-step-complete'
              : index === lifecycleIndex
                ? 'nfc-lifecycle-step-active'
                : '';
          return (
            <div className={`nfc-lifecycle-step ${stateClass}`.trim()} key={step.key} aria-current={index === lifecycleIndex ? 'step' : undefined}>
              <span className="nfc-lifecycle-step-index">{index + 1}</span>
              <span className="nfc-lifecycle-step-copy">
                <strong>{step.label}</strong>
                <span>{step.caption}</span>
              </span>
            </div>
          );
        })}
      </div>

      <section className="nfc-plan-action-surface nfc-v2-plan-actions" aria-label="计划安全操作">
        <div className="nfc-plan-action-guidance">
          <strong>{guidance}</strong>
        </div>
        <ActionBar className="nfc-plan-next">
          {actions[primaryAction]}
          {Object.entries(actions).map(([action, control]) =>
            action !== primaryAction && control ? <React.Fragment key={action}>{control}</React.Fragment> : null)}
        </ActionBar>
        <details className="nfc-v2-plan-more" key={planId}>
          <summary><ConsoleIcon name="chevron-right" size={15} />更多操作</summary>
          <PlanDeleteButton plan={{ ...plan, id: planId }}
            onDelete={() => deleteMutation.mutateAsync()}
            loading={deleteMutation.isPending}
            type="text" size="middle" buttonText="删除计划" />
        </details>
      </section>

      <nav className="nfc-record-evidence-navigation" aria-label="计划核对位置">
        <a href="#plan-snapshot"><ConsoleIcon name="file-text" size={15} />查看计划摘要</a>
        <a href={showRenameResults ? '#plan-item-ledger' : '#plan-change-list'}>
          <ConsoleIcon name="list-checks" size={15} />核对变更清单
        </a>
      </nav>

      {isMediaSortPlan && stageJob && (
        <DataPanel title={stageJob.stage === 'freeze' ? '冻结进度（Freeze）' : '实时校验进度（Validate）'}
          description={`后台任务 #${stageJob.job_id}`}
          action={sqliteIdText(stageJob.job_id) && <Link className="nfc-plan-task-link"
            to={'/tasks?task=' + stageJob.job_id}>查看阶段日志</Link>}
          className="nfc-v2-plan-stage-progress">
          <TaskProgress status={stageJob.status}
            progress={{
              current: stageJob.progress?.current || 0,
              total: stageJob.progress?.total || 0,
              message: stageJob.progress?.message || null,
              percent: null,
            }} showDetails />
          {stageJob.status === 'failed' && (
            <p className="nfc-v2-batch-error" role="alert">
              {stageJob.stage === 'freeze' ? '冻结' : '校验'}失败：{stageJob.error || '请检查任务日志'}
            </p>
          )}
        </DataPanel>
      )}
      {isMediaSortPlan && plan?.active_work_job_id && (
        <DataPanel title="文件执行进度（Execute）"
          description={`执行任务 #${plan.active_work_job_id}，可在任务中心查看日志并取消或暂停。`}
          className="nfc-v2-plan-stage-progress">
          {executionTask ? (
            <TaskProgress status={executionTask.status} progress={executionTask.progress}
              startedAt={executionTask.started_at} showDetails />
          ) : <p role="status" className="nfc-form-note">正在获取 Worker 执行进度…</p>}
        </DataPanel>
      )}

      <div className="nfc-plan-alert-stack nfc-v2-plan-alerts">
        {(plan.kind === 'undo' || plan.metadata?.is_undo) &&
          notice(
            '撤销还原计划 (Undo Plan for #' +
              (plan.metadata?.undo_of_plan_id || plan.metadata?.undo_for_plan_id || 'Unknown') + ')',
            <div>
              本计划为原计划的撤销还原计划。所有操作项已根据底层 Operation Journal 严格倒序排布。
              <div className="nfc-alert-emphasis">
                安全声明：Undo 计划绝不支持直接原地执行，必须严格按照常规生命周期完成 Freeze 冻结与实时 SHA256 校验后方可通过任务中心安全执行。
              </div>
            </div>, 'info',
            (plan.metadata?.undo_of_plan_id || plan.metadata?.undo_for_plan_id) &&
              <ConsoleButton size="sm"
                onClick={() => navigate('/plans/' +
                  (plan.metadata?.undo_of_plan_id || plan.metadata?.undo_for_plan_id))}>
                查看原计划
              </ConsoleButton>,
          )}
        {plan.status === 'stale' && notice(
          isStaleDedupePlan
            ? '去重执行计划已过期锁定 (PLAN_STALE)'
            : isStaleWorkflowPlan
              ? '工作流计划已过期 (PLAN_STALE)'
              : '计划已过期 (PLAN_STALE)',
          isStaleDedupePlan ? <div>
            去重候选文件已被外部修改、移动、删除或哈希变动。去重计划涉及数据安全，严禁原地增量重建。
            <div className="nfc-alert-followup">
              处置建议：请重新执行全量扫描，获取最新重复组快照后
              {workflowMeta
                ? '返回关联工作流（#' + workflowMeta.workflow_id + '）重新生成去重计划。'
                : '前往高级去重页面重新生成计划草案。'}
            </div>
          </div> : isStaleWorkflowPlan
            ? '计划中的源文件已被外部修改、移动、删除或替换。计划已锁定。可基于原工作流历史版本与快照参数重新构建全新草稿。'
            : '计划中的源文件已被外部修改、移动、删除或替换。计划已锁定，严禁执行。如需继续操作，请删除此计划并重新生成。',
          'error',
        )}
        {settings && isSafeMode && notice('只读安全保护模式生效中',
          '系统当前以 ALLOW_MUTATION=false 运行。可安全生成 Dry Run 与 SHA256 校验，但不能直接触发 Execute。')}
      </div>

      <DataPanel
        id="plan-snapshot"
        title="计划摘要"
        description="冻结参数、预期变更与执行前安全上下文。"
        className="nfc-plan-summary nfc-panel-flush"
      >
        <ResponsiveDescriptions items={summaryItems} />
      </DataPanel>

      <DataPanel
        id={showRenameResults ? 'plan-item-ledger' : 'plan-change-list'}
        title="计划项清单"
        description="每一项真实文件操作都必须在校验后由既有 Worker 执行链处理。"
        action={
          <span className="nfc-panel-count">
            {plan.total_items ?? plan.expected_changes} items
          </span>
        }
        className="nfc-panel-flush"
        variant="dense"
      >
        <ResponsiveDataView
          desktop={(plan.items || []).length === 0
            ? <ConsoleEmpty title="暂无计划项" description="当前计划没有可展示的操作项。" />
            : <div className="nfc-v2-plan-table-scroll">
                <table className="nfc-v2-plan-table">
                  <thead><tr>
                    <th scope="col">序号</th><th scope="col">操作</th>
                    <th scope="col">源文件 / 待操作路径</th>
                    <th scope="col">目标路径 / 保留副本</th>
                    <th scope="col">预估容量</th><th scope="col">校验状态</th>
                    <th scope="col">执行备注</th>
                  </tr></thead>
                  <tbody>{(plan.items || []).map(item => (
                    <tr key={item.id || item.source + '_' + item.sequence}>
                      <td className="nfc-mono">#{item.sequence}</td>
                      <td><span className={'nfc-operation-badge nfc-operation-' + item.operation}>
                        {item.operation}</span></td>
                      <td><CodePath value={item.source} /></td>
                      <td>{renderTarget(item)}</td>
                      <td>{item.expected_size > 0 ? formatBytes(item.expected_size) : '—'}</td>
                      <td><StatusBadge status={item.state} /></td>
                      <td>{item.reason || <span className="nfc-table-muted">—</span>}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>}
          mobile={mobileItems}
        />
        <ConsolePagination page={page} pageSize={pageSize}
          total={plan.total_items ?? plan.expected_changes}
          pageSizes={[20, 50, 100, 200]}
          onChange={(p, ps) => { setPage(p); setPageSize(ps); }} />
      </DataPanel>
      </PlanDetailContext>

      <ConsoleConfirmDialog
        open={confirmation !== null}
        onOpenChange={next => { if (!next && !pendingAction && !actionInFlight.current) setConfirmation(null); }}
        title={!executionConfirm ? '确认生成撤销计划？' : fallback ? '极空间授权不可用'
          : recyclePreflight ? '确认移入极空间回收站？' : '确认执行计划？'}
        description={executionConfirm
          ? recyclePreflight ? <RecyclePlanDescription name={plan.name} preflight={recyclePreflight} />
          : checkingRecycle ? <p role="status">正在检查文件去向…</p>
          : !verdict ? <div className="nfc-recycle-preview">
              <p role="alert">无法检查文件去向，请重试。</p>
            </div>
          : <div className="nfc-v2-plan-confirm">
              <p>请核对计划 #{confirmation.id}、当前校验状态、目标路径及全部计划项。</p>
              <p>Execute 将通过既有 Worker 任务队列对真实 NAS 文件进行变更或隔离。</p>
              <p>执行前必须保持 ALLOW_MUTATION=true、Ready/Partial 状态并且没有活动任务。</p>
            </div>
          : <div className="nfc-v2-plan-confirm">
              <p>系统将基于 Operation Journal 已完成的操作倒序创建一份新的 Undo Draft。</p>
              <p>该 Draft 仍需完成 Freeze → Validate → Execute；不会直接原地撤销文件。</p>
            </div>}
        cancelText={fallback ? '终止本次' : '取消'}
        confirmText={!executionConfirm ? '生成撤销计划' : fallback ? '本次改用隔离区' : '确认执行'}
        actionFeedback={executionConfirm && !checkingRecycle && !verdict
          ? <ConsoleButton onClick={() => { void preflight.refetch(); }}>重试检查</ConsoleButton> : undefined}
        confirmVariant={recyclePreflight ? 'primary' : undefined}
        danger={executionConfirm}
        busy={pendingAction}
        disabled={!confirmationValid || executionConfirm && (checkingRecycle || !verdict)}
        onConfirm={() => { void submitConfirmation(); }}
      />

      <OperationJournalDrawer
        planId={planId}
        open={journalDrawerOpen}
        onClose={() => setJournalDrawerOpen(false)}
      />

      {isStaleWorkflowPlan && (
        <StaleRebuildDrawer
          open={rebuildDrawerOpen}
          planId={planId}
          onClose={() => setRebuildDrawerOpen(false)}
          onRebuildSuccess={(newPlanId) => {
            queryClient.invalidateQueries({ queryKey: ['plansList'] });
            navigate(`/plans/${newPlanId}`);
          }}
        />
      )}
    </div>
  );
};
