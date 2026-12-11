import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';

import { DirectoryPicker } from '../DirectoryPicker';
import { CodePath } from '../ui/CodePath';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { ConsoleSelect } from '../ui/ConsoleSelect';
import { ConsoleSheet } from '../ui/ConsoleSheet';

import { settingsApi } from '../../api/domain';
import { getStructuredApiError, type StructuredApiError } from '../../api/errors';
import { tasksApi } from '../../api/tasks';
import { workflowApi } from '../../api/workflows';

import { useAuth } from '../../contexts/AuthContext';
import { isSqliteId, sqliteIdText } from '../../utils/sqliteId';
import { initialUtilityCandidateIds, sanitizeUtilityCandidateIds } from '../../utils/workflowUtilityDraft';
import {
  clearPendingQuickRun, createQuickRunRequestId, getReviewedQuickRun,
  quickRunIndexScope, readQuickRunIndex, rememberQuickRunIndex, type QuickRunIndexReceipt,
  quickRunSubmissionUnknown, readPendingQuickRun, rememberPendingQuickRun, type QuickRunSelection,
} from './workflowQuickRunState';

import { useWorkflowRunActivity, type WorkflowRunReceipt } from './WorkflowRunActivity';
import { WorkflowRunPreview, WorkflowRunReceiptBody, WorkflowRunReceiptFooter, WorkflowRunReceiptIcon } from './WorkflowRunReceipt';
import { WorkflowRunIndexCard } from './WorkflowRunIndexCard';
import { getReviewedUtility, WorkflowUtilityQuickPreview } from './WorkflowUtilityQuickPreview';
import type { WorkflowListItem, WorkflowPreviewResponse, WorkflowQuickRunRequest } from '../../types/workflow';

interface WorkflowQuickRunSheetProps {
  open: boolean;
  onClose: () => void;
  directory?: string;
  workflow?: WorkflowListItem;
}

const previewLimit = 8;

interface SubmitRun {
  selection: QuickRunSelection;
  request: WorkflowQuickRunRequest;
  retry: boolean;
  workflowName: string;
  preview: WorkflowPreviewResponse | null;
}

/** Reset the sheet when a different account or source opens it. */
export function WorkflowQuickRunSheet(props: WorkflowQuickRunSheetProps) {
  const { user } = useAuth();
  const key = JSON.stringify([user?.id, props.directory, props.workflow?.id, props.workflow?.current_revision]);
  return <WorkflowQuickRunSession {...props} key={key} launcher={key} account={sqliteIdText(user?.id)} />;
}

/** Keep input, exact preview and job receipt in the same sheet. */
function WorkflowQuickRunSession({ open, onClose, directory, workflow, launcher, account }: WorkflowQuickRunSheetProps & {
  launcher: string; account: string | null;
}) {
  const [indexReceipt, setIndexReceipt] = useState(() => account ? readQuickRunIndex(launcher) : null);
  const [chosenDirectory, setChosenDirectory] = useState(indexReceipt?.selection.directory ?? directory ?? '');
  const [chosenWorkflow, setChosenWorkflow] = useState(indexReceipt?.selection.workflowId ?? sqliteIdText(workflow?.id) ?? '');
  const [acknowledgement, setAcknowledgement] = useState<WorkflowRunReceipt | null>(null);
  const [utilityPreviewRequested, setUtilityPreviewRequested] = useState(false);
  const [utilitySelection, setUtilitySelection] = useState<string[] | null>(null);
  const activity = useWorkflowRunActivity();
  const closeReceipt = useRef<HTMLElement | null>(null);
  const [submitIssue, setSubmitIssue] = useState<StructuredApiError | null>(null);
  const [indexIssue, setIndexIssue] = useState<StructuredApiError | null>(null);
  const submitting = useRef(false);
  const submittingIndex = useRef(false);
  const queryClient = useQueryClient();
  const fieldId = useId();

  const workflowQuery = useQuery({
    queryKey: ['workflowsList', false], queryFn: () => workflowApi.listWorkflows(),
    enabled: open && !workflow && account !== null, retry: false,
  });
  const allowsUtility = Boolean(directory && !workflow);
  const choices = (workflow ? [workflow] : workflowQuery.data ?? []).filter(item =>
    (item.mode === 'file' || (allowsUtility && item.mode === 'utility')) &&
    !item.archived_at && sqliteIdText(item.id) !== null);
  const selected = choices.find(item => sqliteIdText(item.id) === chosenWorkflow);
  const utility = selected?.mode === 'utility';
  const runDirectory = utility ? directory : chosenDirectory;
  const selection = selected && runDirectory ? {
    workflowId: chosenWorkflow, revision: selected.current_revision, directory: runDirectory,
  } : null;
  const pending = account && selection ? readPendingQuickRun(account, selection) : null;
  const attachedIndex = selection && indexReceipt?.selection.workflowId === selection.workflowId &&
    Boolean(indexReceipt.utilityRecovery) === utility &&
    indexReceipt.selection.revision === selection.revision && indexReceipt.selection.directory === selection.directory
    ? indexReceipt : null;

  const settings = useQuery({
    queryKey: ['settings'], queryFn: settingsApi.getSettings, enabled: open && account !== null, retry: false,
  });
  const indexTaskKey = ['workflow-quick-run-index-task', account, attachedIndex?.jobId];
  const indexTask = useQuery({
    queryKey: indexTaskKey,
    queryFn: async () => {
      const task = await tasksApi.getTaskDetail(attachedIndex!.jobId);
      if (sqliteIdText(task.id) !== attachedIndex!.jobId || task.job_type !== 'index-root' ||
          task.payload?.root !== attachedIndex!.indexDirectory) {
        throw new Error('索引任务与本次目录不匹配');
      }
      return task;
    },
    enabled: open && account !== null && attachedIndex !== null && !acknowledgement,
    retry: false,
    refetchInterval: query => {
      const status = query.state.data?.status;
      return query.state.error || status === 'completed' || status === 'failed' || status === 'cancelled' ? false : 1500;
    },
  });
  const startIndex = useMutation({
    mutationFn: async ({ selection, indexDirectory, utilityRecovery }: Omit<QuickRunIndexReceipt, 'jobId'>) => {
      const result = await workflowApi.indexForQuickRun(selection.workflowId, {
        revision: selection.revision, directory: selection.directory, index_directory: indexDirectory,
        ...(utilityRecovery ? { utility_recovery: utilityRecovery } : {}),
      });
      if (typeof result?.job_id !== 'string' || !isSqliteId(result.job_id) || result.index_directory !== indexDirectory) {
        throw new Error('服务端未返回与本次范围一致的索引任务');
      }
      return { selection, indexDirectory, jobId: result.job_id, utilityRecovery };
    },
    onSuccess: receipt => {
      rememberQuickRunIndex(launcher, receipt);
      setIndexReceipt(receipt);
      void queryClient.invalidateQueries({ queryKey: ['workflow-quick-run-index-task', account, receipt.jobId] });
      void queryClient.invalidateQueries({ queryKey: ['tasksList'] });
    },
    onError: error => setIndexIssue(getStructuredApiError(error)),
    onSettled: () => { submittingIndex.current = false; },
  });
  const indexCompleted = indexTask.data?.status === 'completed' && !indexTask.isError;
  const indexFailed = !indexTask.isError && (indexTask.data?.status === 'failed' || indexTask.data?.status === 'cancelled');
  const indexing = startIndex.isPending || (attachedIndex !== null && !indexCompleted && !indexFailed);
  const completedIndexId = indexCompleted ? attachedIndex?.jobId : undefined;
  const utilityIndexJobId = utility ? completedIndexId : undefined;
  const requestedUtilityPreview = utilityPreviewRequested || Boolean(utility && attachedIndex);
  const preview = useQuery({
    queryKey: ['workflow-quick-run-preview', account, selection?.workflowId, selection?.revision, selection?.directory,
      completedIndexId, selected?.mode],
    queryFn: () => workflowApi.previewWorkflow(selection!.workflowId, {
      revision: selection!.revision,
      ...(utility ? { utility_directory: selection!.directory } : { runtime_inputs: { directory: selection!.directory } }),
      ...(utilityIndexJobId ? { utility_index_job_id: utilityIndexJobId } : {}),
      page: 1, page_size: previewLimit, only_changed: true,
    }),
    enabled: open && account !== null && selection !== null && (!utility || requestedUtilityPreview) &&
      !pending && !acknowledgement && !indexing && !indexFailed,
    retry: false, staleTime: 0, gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false,
  });
  const reviewed = utility ? null : getReviewedQuickRun(selection, preview.data);
  const reviewedUtility = utility && requestedUtilityPreview && !indexing && !indexFailed
    ? getReviewedUtility(selection, preview.data) : null;
  const selectedCandidates = reviewedUtility ? sanitizeUtilityCandidateIds(reviewedUtility.summary.candidates,
    utilitySelection ?? initialUtilityCandidateIds(reviewedUtility.summary)) : [];
  const approvedPreview = reviewedUtility?.preview ?? reviewed;
  const canConfirm = account !== null && settings.data?.allow_mutation === true && !indexing && !indexFailed && !preview.isFetching &&
    !preview.isError && !settings.isError && !submitIssue &&
    (utility ? selectedCandidates.length > 0 : (reviewed?.planned_operations_count ?? 0) > 0);

  const submit = useMutation({
    mutationFn: async ({ selection, request }: SubmitRun) => {
      const receipt = await workflowApi.quickRun(selection.workflowId, request);
      if (!receipt || typeof receipt.job_id !== 'string' || !isSqliteId(receipt.job_id)) {
        throw new Error('服务端未返回可识别的任务编号');
      }
      return receipt.job_id;
    },
    onSuccess: (id, { selection, workflowName, preview }) => {
      const receipt = { jobId: id, directory: selection.directory, workflowName,
        revision: selection.revision, preview };
      setAcknowledgement(receipt);
      if (account) clearPendingQuickRun(account, selection);
      clearIndex();
      activity?.remember(receipt);
      void queryClient.invalidateQueries({ queryKey: ['tasksList'] });
    },
    onError: (error, { selection, retry }) => {
      const issue = getStructuredApiError(error);
      if (account && !quickRunSubmissionUnknown(issue.status) && !(retry && (issue.status === 401 || issue.status === 403))) {
        clearPendingQuickRun(account, selection);
      }
      setSubmitIssue(issue);
    },
    onSettled: () => { submitting.current = false; },
  });

  useEffect(() => {
    if (open) return;
    const remembered = account ? readQuickRunIndex(launcher) : null;
    setIndexReceipt(remembered);
    setChosenDirectory(remembered?.selection.directory ?? directory ?? '');
    setChosenWorkflow(remembered?.selection.workflowId ?? sqliteIdText(workflow?.id) ?? '');
    setAcknowledgement(null);
    setUtilityPreviewRequested(false);
    setUtilitySelection(null);
    setSubmitIssue(null);
    setIndexIssue(null);
  }, [open, directory, workflow?.id, launcher, account]);

  useEffect(() => {
    if (open && acknowledgement) closeReceipt.current?.focus({ preventScroll: true });
  }, [open, acknowledgement]);

  /** Confirm once per reviewed input, or retry the already confirmed request. */
  function submitReviewedRun() {
    if (submitting.current || submittingIndex.current || !selection || !selected || !account || acknowledgement) return;
    let request = pending;
    if (!request) {
      if (!canConfirm || !approvedPreview) return;
      try {
        request = {
          revision: selection.revision, directory: selection.directory,
          expected_compile_digest: approvedPreview.compile_digest, request_id: createQuickRunRequestId(),
          ...(utility ? { selected_candidate_ids: selectedCandidates } : {}),
          ...(utilityIndexJobId ? { utility_index_job_id: utilityIndexJobId } : {}),
        };
      } catch {
        setSubmitIssue({ message: '无法生成本次请求编号，请重新预览后再试。' });
        return;
      }
    }
    submitting.current = true;
    setSubmitIssue(null);
    rememberPendingQuickRun(account, selection, request);
    submit.mutate({ selection, request, retry: pending !== null, workflowName: selected.name, preview: reviewed });
  }

  /** Input changes discard feedback for a different execution scope. */
  function selectDirectory(value: string | string[]) {
    if (locked || submitting.current || submittingIndex.current || typeof value !== 'string') return;
    if (value === chosenDirectory) return;
    setChosenDirectory(value);
    clearIndex();
    setSubmitIssue(null);
  }

  /** Remove a receipt that belongs to a different directory or workflow. */
  function clearIndex() {
    rememberQuickRunIndex(launcher, null);
    setIndexReceipt(null);
    setIndexIssue(null);
  }

  const busy = submit.isPending;
  const locked = busy || indexing || Boolean(pending || acknowledgement);
  const previewIssue = preview.isError ? getStructuredApiError(preview.error) : null;
  const recommendedIndex = quickRunIndexScope(previewIssue, selection, utility);
  const indexScope = recommendedIndex ?? attachedIndex?.indexDirectory ?? null;
  const scopeChanged = indexIssue?.code === 'WORKFLOW_INDEX_SCOPE_CHANGED';
  const offerIndex = !pending && !indexing && !scopeChanged && Boolean(indexFailed || recommendedIndex);
  const canIndex = offerIndex && settings.data?.allow_mutation === true && !settings.isError && !preview.isFetching;
  const utilityOutsideScope = utility && previewIssue?.code === 'UTILITY_SCOPE_OUTSIDE_WORKFLOW';
  const utilityIndexInvalid = utility && Boolean(attachedIndex) &&
    [previewIssue?.code, submitIssue?.code].includes('WORKFLOW_UTILITY_INDEX_INVALID');
  const retryReview = !pending && !indexing && !offerIndex && !utilityOutsideScope && Boolean(previewIssue || submitIssue || scopeChanged);
  const indexReadFailed = indexing && attachedIndex && !startIndex.isPending && indexTask.isError;
  const launchButton = !acknowledgement && !retryReview && !indexing && !offerIndex && !utilityOutsideScope;
  const requestUtilityPreview = utility && !requestedUtilityPreview && !pending;
  const indexPhase = indexing ? indexReadFailed ? 'unavailable' : 'running'
    : indexFailed || indexIssue && !scopeChanged ? 'failed'
    : recommendedIndex ? previewIssue?.code === 'WORKFLOW_DIRECTORY_STALE' ? 'stale' : 'missing'
    : indexCompleted && approvedPreview && !preview.isFetching ? 'ready' : null;

  /** Index only the scope already shown in the drawer, without submitting a file-operation plan. */
  function submitReviewedIndex() {
    if (!canIndex || !selection || !indexScope || submitting.current || submittingIndex.current) return;
    submittingIndex.current = true;
    setIndexIssue(null);
    setSubmitIssue(null);
    startIndex.mutate({ selection, indexDirectory: indexScope, utilityRecovery: utility ? true : undefined });
  }

  /** Return to an unprepared utility preview before asking for a replacement proof. */
  function resetUtilityIndexPreview() {
    clearIndex();
    setUtilitySelection(null);
    setUtilityPreviewRequested(true);
  }

  return (
    <ConsoleSheet open={open} onClose={onClose} title="运行工作流" mobileDetents
      leadingIcon={acknowledgement ? <WorkflowRunReceiptIcon /> : undefined}
      description={acknowledgement ? '本次目录与执行结果'
        : utility ? '沿用已保存的规则，预览当前选中的目录。' : '本次目录只用于当前任务，工作流规则依据已保存版本。'}
      className={'nfc-workflow-quick-run' + (acknowledgement ? ' nfc-workflow-run-receipt' : '')}
      dismissDisabled={busy || startIndex.isPending}
      footer={acknowledgement ? <WorkflowRunReceiptFooter receipt={acknowledgement} onClose={onClose} closeRef={closeReceipt} /> : <>
        {utility && reviewedUtility && <span className="nfc-workflow-utility-selection-count" aria-live="polite">
          已选 {selectedCandidates.length.toLocaleString()} 项
        </span>}
        <ConsoleButton disabled={busy || startIndex.isPending} onClick={onClose}>{indexing ? '收起' : pending ? '关闭' : '取消'}</ConsoleButton>
        {utilityOutsideScope && <Link to="/workflows" onClick={onClose}
          className="nfc-console-button nfc-console-button-primary nfc-console-button-md">打开工作流中心</Link>}
        {indexReadFailed ? <ConsoleButton variant="primary" loading={indexTask.isFetching} onClick={() => {
          if (getStructuredApiError(indexTask.error).status === 404) {
            if (utility) resetUtilityIndexPreview();
            else {
              clearIndex();
              void preview.refetch();
            }
          } else {
            void indexTask.refetch();
          }
        }}>{getStructuredApiError(indexTask.error).status === 404 ? '重新预览' : '重新读取进度'}</ConsoleButton>
          : indexing ? <ConsoleButton variant="primary" disabled>正在建立索引</ConsoleButton>
          : offerIndex && <ConsoleButton variant="primary" disabled={!canIndex} onClick={submitReviewedIndex}>
            {indexFailed || indexIssue ? '重试索引' : indexPhase === 'stale' ? '刷新索引并预览' : '建立索引并预览'}
          </ConsoleButton>}
        {retryReview && !acknowledgement && <ConsoleButton variant="primary" loading={preview.isFetching} onClick={() => {
          setSubmitIssue(null);
          if (utilityIndexInvalid) {
            resetUtilityIndexPreview();
            return;
          }
          if (utility) setUtilitySelection(null);
          if (scopeChanged) clearIndex();
          void preview.refetch();
        }}>重新预览</ConsoleButton>}
        {launchButton && requestUtilityPreview && <ConsoleButton variant="primary"
          onClick={() => setUtilityPreviewRequested(true)}>生成预览</ConsoleButton>}
        {launchButton && !requestUtilityPreview && <ConsoleButton variant="primary"
          leadingIcon={indexPhase === 'ready' ? undefined : <ConsoleIcon name="play" size={16} />}
          disabled={!pending && !canConfirm} loading={busy}
          onClick={submitReviewedRun}>{busy ? '正在提交' : pending ? '重试原提交' : '确认执行'}</ConsoleButton>}
      </>}>
      {acknowledgement ? <WorkflowRunReceiptBody receipt={acknowledgement} /> : <div className="nfc-workflow-quick-run-stack">
        {directory && <DirectoryField value={runDirectory ?? directory} onChange={selectDirectory}
          disabled={locked || utility} indexing={indexing} previewOnly={utility} />}
        <section className="nfc-workflow-quick-run-field">
          {(workflow || (locked && selected)) ? <>
            <h3>工作流</h3>
            <div className="nfc-workflow-quick-run-selection">
              <ConsoleIcon name="workflow" size={16} />
              <span>{(workflow ?? selected)?.name}</span>
              <small>第 {(workflow ?? selected)?.current_revision} 版</small>
            </div>
          </> : <ConsoleSelect id={fieldId} label="工作流" value={chosenWorkflow}
            disabled={locked || workflowQuery.isPending}
            options={[{ value: '', label: allowsUtility ? '选择已保存的工作流' : '选择已保存的文件规则流', disabled: true },
              ...choices.map(item => ({ value: sqliteIdText(item.id)!, label:
                `${item.name} · 第 ${item.current_revision} 版${item.mode === 'utility' ? ' · 目录工具流' : ''}` }))]}
            onChange={value => {
              if (locked || submitting.current || submittingIndex.current || chosenWorkflow === value) return;
              setChosenWorkflow(value);
              setUtilityPreviewRequested(false);
              setUtilitySelection(null);
              clearIndex();
              setSubmitIssue(null);
            }} />}
          {!workflow && workflowQuery.isError ? <div role="alert" className="nfc-workflow-quick-run-feedback">
            <p>{getStructuredApiError(workflowQuery.error).message}</p>
            <ConsoleButton size="sm" onClick={() => { void workflowQuery.refetch(); }}>重新读取工作流</ConsoleButton>
          </div> : !workflow && workflowQuery.isPending ? <p role="status">正在读取工作流…</p>
            : choices.length === 0 ? <p>{allowsUtility ? '当前没有可运行的工作流。' : '当前没有可运行的文件规则流。'}</p> : null}
        </section>
        {utility && !utilityOutsideScope && <section className="nfc-workflow-quick-run-hint">
          <strong>目录工具流</strong>
          <p>检查当前目录下的直属子文件夹。确认后，后台自动冻结、校验并执行已选项。</p>
        </section>}
        {!directory && <DirectoryField value={chosenDirectory} onChange={selectDirectory} disabled={locked} indexing={indexing} />}
        {(!settings.data?.allow_mutation || settings.isError) && !settings.isPending && (
          <p className="nfc-workflow-quick-run-hint" role="status">
            {settings.isError ? '暂时无法确认执行权限。' : '当前部署为只读模式，可以核对预览。'}
            {settings.isError && <ConsoleButton size="sm" variant="ghost"
              onClick={() => { void settings.refetch(); }}>重新读取权限</ConsoleButton>}
          </p>
        )}
        {pending && !busy && <p className="nfc-workflow-quick-run-hint" role="status">上次提交仍待确认，重试会沿用同一请求编号。</p>}
        {submitIssue && <RunIssue issue={submitIssue} title="暂未取得执行回执" />}
        {preview.isFetching && !pending && !indexing && <p className="nfc-workflow-quick-run-hint" role="status">正在生成本次目录的预览…</p>}
        {indexPhase && indexScope && !pending && !scopeChanged && <WorkflowRunIndexCard
          phase={indexPhase} indexDirectory={indexScope} jobId={attachedIndex?.jobId} utilityRecovery={utility}
          progress={indexTask.data?.progress} waiting={!indexTask.data || indexTask.data.status === 'queued'}
          detail={indexReadFailed ? getStructuredApiError(indexTask.error).message
            : indexPhase === 'failed' ? indexIssue?.message || indexTask.data?.error || undefined : undefined} />}
        {utilityOutsideScope && previewIssue ? <RunIssue issue={previewIssue} title="选中目录超出工作流范围"
          path={previewIssue.details?.scope_path} />
          : scopeChanged && indexIssue ? <RunIssue issue={indexIssue} title="索引范围已变化" />
          : previewIssue && !pending && !indexing && !offerIndex && <RunIssue issue={previewIssue} title="预览未通过" />}
        {preview.data && (!utility || requestedUtilityPreview) && !approvedPreview && !previewIssue && !pending && !indexing &&
          <p role="alert">预览无法核对当前目录或工作流版本，请重新选择。</p>}
        {reviewed && !previewIssue && !indexing && !indexFailed && <WorkflowRunPreview preview={reviewed} />}
        {reviewedUtility && !previewIssue && <WorkflowUtilityQuickPreview summary={reviewedUtility.summary}
          selection={selectedCandidates} disabled={locked || preview.isFetching} onChange={setUtilitySelection} />}
      </div>}
    </ConsoleSheet>
  );
}

function DirectoryField({ value, onChange, disabled, indexing, previewOnly = false }: {
  value: string; onChange: (value: string | string[]) => void; disabled: boolean; indexing: boolean; previewOnly?: boolean;
}) {
  return <section className="nfc-workflow-quick-run-field">
    <h3>{previewOnly ? '本次预览目录' : '本次执行目录'}</h3>
    {previewOnly || disabled && !indexing ? <div className="nfc-workflow-quick-run-selection">
      <ConsoleIcon name="folder" size={16} /><CodePath value={value} copy={false} />
    </div> : <DirectoryPicker value={value} onChange={onChange} allowManualInput={false} disabled={disabled} />}
  </section>;
}

function RunIssue({ issue, title, path }: { issue: StructuredApiError; title: string; path?: unknown }) {
  const target = typeof path === 'string' ? path : typeof issue.details?.target === 'string' ? issue.details.target : null;
  return <section className="nfc-workflow-quick-run-feedback" data-tone="error" role="alert">
    <h3>{title}</h3><p>{issue.message}</p>
    {target && <CodePath value={target} />}
  </section>;
}
