import React, { useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { settingsApi } from '../../api/domain';
import { workflowApi } from '../../api/workflows';
import { getStructuredApiError } from '../../api/errors';
import type {
  WorkflowRevisionCleanupPreview, WorkflowRevisionResponse, WorkflowResponse,
} from '../../types/workflow';
import { formatDateTime } from '../../utils/format';
import { useAuth } from '../../contexts/AuthContext';
import { useResponsive } from '../../hooks/useResponsive';
import { copyExactText } from '../../utils/clipboard';
import { canConfirmRevisionDrawerRollback } from '../../utils/workflowRevisionActions';
import { ConsoleSheet } from '../ui/ConsoleSheet';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleConfirmDialog } from '../ui/ConsoleConfirmDialog';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { ConsoleEmpty } from '../ui/ConsoleEmpty';
import { useConsoleToast } from '../ui/ConsoleToast';

interface RevisionDrawerProps {
  open: boolean;
  workflowId: number;
  currentRevision: number;
  isBuiltin?: boolean;
  isArchived?: boolean;
  onClose: () => void;
  onJumpToRevision?: (revision: number) => void;
  onRollbackSuccess: (res: WorkflowResponse) => void;
}

interface RollbackIntent { revision: number; expectedRevision: number }
interface CleanupIntent { workflowId: number; preview: WorkflowRevisionCleanupPreview }

const retentionLabels = {
  current: '当前',
  plan: '计划引用',
  schedule: '定时任务引用',
  run: '运行任务引用',
} as const;

/** Render the exact deletion scope captured when the administrator opened confirmation. */
function RevisionCleanupScope({ preview }: { preview: WorkflowRevisionCleanupPreview }) {
  const otherRetained = preview.retained
    .filter(item => item.revision !== preview.current_revision)
    .map(item => `r${item.revision}`);
  return (
    <>
      <p>将永久删除 <strong>{preview.removable_revisions.length} 个未被引用的旧版本</strong>。清除后，这些版本无法查看或回滚。</p>
      <div className="nfc-v2-revision-cleanup-scope">
        <div><span>当前版本</span><strong>r{preview.current_revision}</strong></div>
        <div><span>其他保留版本</span><strong>{otherRetained.join('、') || '无'}</strong></div>
      </div>
      <details className="nfc-v2-revision-cleanup-details">
        <summary>查看待清除版本</summary>
        <p>{preview.removable_revisions.map(revision => `r${revision}`).join('、')}</p>
      </details>
    </>
  );
}

/** Clipboard fallback for NAS non-HTTPS hosts, preserving the complete SHA text. */
function copyUsingSelection(value: string): boolean {
  const field = document.createElement('textarea');
  const previous = document.activeElement;
  field.value = value;
  field.readOnly = true;
  field.setAttribute('aria-hidden', 'true');
  field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  document.body.appendChild(field);
  try {
    field.focus();
    field.select();
    return document.execCommand('copy');
  } finally {
    field.remove();
    if (previous instanceof HTMLElement) previous.focus();
  }
}

const CopyableRevisionDigest: React.FC<{ sha: string }> = ({ sha }) => {
  const [feedback, setFeedback] = useState<{ sha: string; result: string } | null>(null);
  const copy = async () => {
    const result = await copyExactText(sha, {
      writer: navigator.clipboard,
      fallback: copyUsingSelection,
    });
    setFeedback({ sha, result });
  };
  const status = feedback?.sha === sha
    ? feedback.result === 'copied' ? '已复制'
      : feedback.result === 'failed' ? '复制失败，请手动选择' : '请手动选择复制'
    : '';

  if (!sha) return <span>—</span>;
  return (
    <span className="nfc-v2-revision-digest">
      <code title={sha}>{sha}</code>
      <button type="button" className="nfc-v2-revision-copy"
        title="复制完整 Definition SHA256" aria-label="复制完整 Definition SHA256"
        onClick={() => { void copy(); }}>
        <ConsoleIcon name="copy" size={15} />
      </button>
      <span role="status" aria-live="polite" className="nfc-v2-revision-copy-state">{status}</span>
    </span>
  );
};

/** Inspect immutable revisions, with separately confirmed rollback and history cleanup. */
export const RevisionDrawer: React.FC<RevisionDrawerProps> = ({
  open, workflowId, currentRevision, isBuiltin = false, isArchived = false,
  onClose, onJumpToRevision, onRollbackSuccess,
}) => {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { isMobile } = useResponsive();
  const toast = useConsoleToast();
  const queryClient = useQueryClient();
  const rollbackInFlight = useRef(false);
  const cleanupInFlight = useRef(false);
  const cleanupButton = useRef<HTMLButtonElement>(null);
  const cleanupSummary = useRef<HTMLDivElement>(null);
  const definitionOpener = useRef<HTMLButtonElement | null>(null);
  const [openRevision, setInspectRevision] = useState<WorkflowRevisionResponse | null>(null);
  const leavingRevision = useRef<WorkflowRevisionResponse | null>(null);
  const inspectRevision = openRevision ?? leavingRevision.current;
  const [rollbackIntent, setRollbackIntent] = useState<RollbackIntent | null>(null);
  const [cleanupIntent, setCleanupIntent] = useState<CleanupIntent | null>(null);
  const [cleanupStatus, setCleanupStatus] = useState('');

  const { data: revisions, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['workflowRevisions', workflowId],
    queryFn: () => workflowApi.listRevisions(workflowId),
    enabled: open && !!workflowId,
  });
  const canQueryCleanup = open && !!workflowId && user?.role === 'admin' && !isBuiltin;
  const { data: settings, isError: settingsError } = useQuery({
    queryKey: ['settings'],
    queryFn: settingsApi.getSettings,
    enabled: canQueryCleanup,
  });
  const allowCleanup = canQueryCleanup && !settingsError && settings?.allow_mutation && settings.allow_delete;
  const cleanupQueryKey = ['workflowRevisionCleanup', workflowId] as const;
  const cleanupPreview = useQuery({
    queryKey: cleanupQueryKey,
    queryFn: () => workflowApi.previewRevisionCleanup(workflowId),
    enabled: Boolean(allowCleanup),
  });
  const cleanup = allowCleanup && cleanupPreview.isSuccess ? cleanupPreview.data : undefined;
  const currentHistoryRevision = cleanup?.current_revision ?? currentRevision;
  const retained = new Map(cleanup?.retained.map(item => [item.revision, item.reasons]));
  const removableCount = cleanup?.removable_revisions.length ?? 0;
  const revisionItems = revisions || [];
  const revisionNumbers = revisionItems.map(item => item.revision);

  const cleanupMutation = useMutation({
    mutationFn: ({ workflowId: id, preview }: CleanupIntent) =>
      workflowApi.cleanupRevisions(id, {
        expected_current_revision: preview.current_revision,
        expected_revisions: preview.removable_revisions,
      }),
    onSuccess: async ({ deleted_revisions }, { workflowId: id }) => {
      await Promise.all([refetch(), cleanupPreview.refetch()]);
      setCleanupIntent(null);
      toast.success(`已清除 ${deleted_revisions.length} 个历史版本`);
      for (const revision of deleted_revisions) {
        const queryKey = ['workflowRevisionDetail', id, revision];
        queryClient.removeQueries({ queryKey, exact: true, type: 'inactive' });
        void queryClient.invalidateQueries({ queryKey, exact: true, type: 'active' });
      }
      void queryClient.invalidateQueries({ queryKey: ['auditEvents'] });
    },
    onError: async err => {
      const { status, code, message } = getStructuredApiError(err);
      if (status === 409 && code !== 'WORKFLOW_REVISION_CLEANUP_REFERENCE_INVALID') {
        setCleanupStatus('可清除的版本范围已变化，请重新核对后再确认。');
        void queryClient.invalidateQueries({ queryKey: ['workflowDetail', workflowId] });
        void queryClient.invalidateQueries({ queryKey: ['workflowsList'] });
      } else {
        setCleanupStatus(message || '清除历史版本失败，请重新核对。');
      }
      await Promise.all([refetch(), cleanupPreview.refetch()]);
      setCleanupIntent(null);
    },
    onSettled: () => { cleanupInFlight.current = false; },
  });
  const cleanupBusy = cleanupInFlight.current || cleanupMutation.isPending;
  const isAllowedRollback = (revision: number) =>
    canConfirmRevisionDrawerRollback({
      role: user?.role, isBuiltin, isArchived, currentRevision,
      selectedRevision: revision, expectedRevision: currentRevision,
      availableRevisions: revisionNumbers, busy: rollbackInFlight.current || rollbackMutation.isPending,
    });

  const rollbackMutation = useMutation({
    mutationFn: (intent: RollbackIntent) =>
      workflowApi.rollbackWorkflow(workflowId, {
        target_revision: intent.revision,
        expected_current_revision: intent.expectedRevision,
      }),
    onSuccess: (data) => {
      setRollbackIntent(null);
      toast.success(`已成功回滚至版本 r${data.current_revision}`);
      void refetch();
      void queryClient.invalidateQueries({ queryKey: cleanupQueryKey });
      onRollbackSuccess(data);
    },
    onError: err => {
      setRollbackIntent(null);
      toast.error(getStructuredApiError(err).message || '回滚失败');
    },
    onSettled: () => { rollbackInFlight.current = false; },
  });

  const canOpenCleanup = Boolean(cleanup && removableCount && !isError && !isLoading &&
    !cleanupBusy && !rollbackIntent && !rollbackInFlight.current && !rollbackMutation.isPending);

  /** Keep the reviewed scope stable while background queries update the history. */
  function requestCleanup() {
    if (!canOpenCleanup || !cleanup || cleanupIntent) return;
    setCleanupStatus('');
    setCleanupIntent({ workflowId, preview: cleanup });
  }

  /** The server compares this exact scope and the live dependencies in one transaction. */
  function confirmCleanup() {
    if (!allowCleanup || !cleanupIntent || cleanupIntent.workflowId !== workflowId ||
        cleanupInFlight.current || cleanupMutation.isPending || rollbackInFlight.current || rollbackMutation.isPending) return;
    cleanupInFlight.current = true;
    cleanupMutation.mutate(cleanupIntent);
  }

  const handleClose = () => {
    if (rollbackMutation.isPending || rollbackInFlight.current || cleanupBusy) return;
    setInspectRevision(null);
    setRollbackIntent(null);
    setCleanupIntent(null);
    setCleanupStatus('');
    onClose();
  };

  /** Let the editor decide whether leaving its draft requires confirmation. */
  function jumpToRevision(revision: number) {
    if (!Number.isSafeInteger(revision) || revision < 1 || !revisionNumbers.includes(revision)) return;
    if (rollbackMutation.isPending || rollbackInFlight.current || cleanupBusy) return;
    if (onJumpToRevision) {
      onJumpToRevision(revision);
      return;
    }
    handleClose();
    navigate(`/workflows/${workflowId}?revision=${revision}`);
  }

  const requestRollback = (revision: number) => {
    if (cleanupIntent || cleanupBusy || !isAllowedRollback(revision)) return;
    setRollbackIntent({ revision, expectedRevision: currentRevision });
  };

  const confirmRollback = () => {
    if (!rollbackIntent || rollbackInFlight.current || rollbackMutation.isPending || cleanupIntent || cleanupBusy) return;
    if (!canConfirmRevisionDrawerRollback({
      role: user?.role, isBuiltin, isArchived, currentRevision,
      selectedRevision: rollbackIntent.revision,
      expectedRevision: rollbackIntent.expectedRevision,
      availableRevisions: revisionNumbers, busy: rollbackMutation.isPending || rollbackInFlight.current,
    })) {
      setRollbackIntent(null);
      return;
    }
    rollbackInFlight.current = true;
    rollbackMutation.mutate(rollbackIntent);
  };

  /** Show the same version markers in the desktop table and mobile cards. */
  function revisionVersion(revision: number) {
    return <span className="nfc-v2-revision-version">
      <strong>r{revision}</strong>
      {revision === currentHistoryRevision && <span className="nfc-v2-revision-current">当前</span>}
      {retained.get(revision)?.filter(reason => reason !== 'current').map(reason => (
        <span key={reason} className="nfc-v2-revision-retained">{retentionLabels[reason]}</span>
      ))}
    </span>;
  }

  const cleanupFooter = allowCleanup ? (
    <>
      <div className="nfc-v2-revision-cleanup-summary" ref={cleanupSummary} tabIndex={-1} aria-live="polite">
        <strong>{cleanupPreview.isError ? '无法检查可清除的版本'
          : !cleanup ? '正在检查历史版本…'
          : removableCount ? `${removableCount} 个旧版本可清除` : '没有可清除的旧版本'}</strong>
        {cleanup && <span>保留当前版本及 {cleanup.retained.filter(item => item.revision !== cleanup.current_revision).length} 个仍被引用的版本</span>}
        {cleanupStatus && <span role="alert">{cleanupStatus}</span>}
      </div>
      {cleanupPreview.isError
        ? <ConsoleButton size="sm" onClick={() => { void cleanupPreview.refetch(); }}>重试</ConsoleButton>
        : <ConsoleButton ref={cleanupButton} size="sm" variant="danger" disabled={!canOpenCleanup}
            leadingIcon={<ConsoleIcon name="trash" size={15} />} onClick={requestCleanup}>清除历史版本</ConsoleButton>}
    </>
  ) : null;

  const revisionActions = (record: WorkflowRevisionResponse) => (
    <div className="nfc-v2-revision-actions">
      <ConsoleButton size="sm" leadingIcon={<ConsoleIcon name="file-text" size={15} />}
        onClick={event => {
          definitionOpener.current = event.currentTarget;
          leavingRevision.current = record;
          setInspectRevision(record);
        }}>查看</ConsoleButton>
      {record.revision !== currentHistoryRevision && (
        <ConsoleButton size="sm" leadingIcon={<ConsoleIcon name="arrow-right" size={15} />}
          onClick={() => jumpToRevision(record.revision)}>跳转</ConsoleButton>
      )}
      {record.revision !== currentHistoryRevision && isAllowedRollback(record.revision) && (
        <ConsoleButton size="sm" variant="danger" loading={rollbackMutation.isPending}
          leadingIcon={<ConsoleIcon name="history" size={15} />}
          onClick={() => requestRollback(record.revision)}>回滚</ConsoleButton>
      )}
    </div>
  );

  return (
    <>
      <ConsoleSheet open={open} onClose={handleClose}
        title={`工作流 #${workflowId} · 版本历史`}
        description="每个已保存版本都有独立的 Definition SHA256。"
        className="nfc-v2-revision-sheet nfc-reading-sheet"
        footer={cleanupFooter} dismissDisabled={rollbackMutation.isPending || cleanupBusy}>
        {isError && (
          <div className="nfc-v2-revision-error" role="alert">
            <strong>获取版本历史失败</strong>
            <p>{getStructuredApiError(error).message}</p>
            <ConsoleButton size="sm" onClick={() => { void refetch(); }}>重试</ConsoleButton>
          </div>
        )}
        {isLoading && (
          <div className="nfc-v2-revision-loading" role="status">
            <span className="nfc-console-spinner" aria-hidden="true" />加载版本历史中…
          </div>
        )}
        {!isLoading && !isError && revisionItems.length === 0 && (
          <ConsoleEmpty title="暂无历史修订版本" description="此工作流还没有可查看的修订记录。" />
        )}
        {!isLoading && !isError && revisionItems.length > 0 && (
          isMobile ? (
            <div className="nfc-revision-mobile-list nfc-v2-revision-mobile-list">
              {revisionItems.map(record => (
                <article className="nfc-revision-mobile-card nfc-v2-revision-mobile-card" key={record.revision}>
                  <div className="nfc-revision-mobile-topline">
                    {revisionVersion(record.revision)}
                    <time dateTime={record.created_at}>{formatDateTime(record.created_at)}</time>
                  </div>
                  <span className="nfc-v2-revision-field-label">Definition SHA256</span>
                  <CopyableRevisionDigest sha={record.definition_sha256} />
                  {revisionActions(record)}
                </article>
              ))}
            </div>
          ) : (
            <div className="nfc-v2-revision-table-wrap">
              <table className="nfc-v2-revision-table">
                <caption className="nfc-v2-sr-only">工作流的不可变历史修订版本</caption>
                <thead><tr><th scope="col">版本</th><th scope="col">Definition SHA256</th>
                  <th scope="col">修改时间</th><th scope="col">操作</th></tr></thead>
                <tbody>
                  {revisionItems.map(record => (
                    <tr key={record.revision}>
                      <td>{revisionVersion(record.revision)}</td>
                      <td><CopyableRevisionDigest sha={record.definition_sha256} /></td>
                      <td><time dateTime={record.created_at}>{formatDateTime(record.created_at)}</time></td>
                      <td>{revisionActions(record)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
      </ConsoleSheet>

      <Dialog.Root open={openRevision !== null} onOpenChange={next => {
        if (!next) setInspectRevision(null);
      }}>
        <Dialog.Portal>
          <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-v2-revision-inspect-overlay" />
          <Dialog.Content className="nfc-v2-dialog nfc-v2-revision-inspect nfc-overlay-modal nfc-reading-dialog"
            onCloseAutoFocus={event => {
              leavingRevision.current = null;
              const opener = definitionOpener.current;
              definitionOpener.current = null;
              if (!opener?.isConnected || opener.disabled) return;
              event.preventDefault();
              opener.focus({ preventScroll: true });
            }}>
            <header className="nfc-v2-dialog-heading">
              <ConsoleIcon name="file-text" size={19} />
              <div>
                <Dialog.Title>工作流定义 · r{inspectRevision?.revision ?? '—'}</Dialog.Title>
                <Dialog.Description>只读历史定义，SHA256 必须与服务器保存的修订版本保持一致。</Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button type="button" aria-label="关闭定义详情" className="nfc-v2-dialog-close">
                  <ConsoleIcon name="x" size={18} />
                </button>
              </Dialog.Close>
            </header>
            {inspectRevision && (
              <div className="nfc-v2-revision-definition">
                <span className="nfc-v2-revision-field-label">Definition SHA256</span>
                <CopyableRevisionDigest sha={inspectRevision.definition_sha256} />
                <pre className="nfc-code-block nfc-v2-revision-json" tabIndex={0} aria-label="工作流原始定义">
                  {JSON.stringify(inspectRevision.definition, null, 2)}
                </pre>
              </div>
            )}
            <footer className="nfc-v2-confirm-actions">
              <ConsoleButton onClick={() => setInspectRevision(null)}>关闭</ConsoleButton>
            </footer>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConsoleConfirmDialog open={rollbackIntent !== null}
        onOpenChange={next => {
          if (!next && !rollbackMutation.isPending) setRollbackIntent(null);
        }}
        title="确认回滚至该历史版本？"
        description={`系统将生成新修订版本并恢复至第 r${rollbackIntent?.revision ?? '—'} 版定义。`}
        confirmText="确认回滚" danger
        busy={rollbackMutation.isPending || rollbackInFlight.current}
        disabled={!rollbackIntent || !canConfirmRevisionDrawerRollback({
          role: user?.role, isBuiltin, isArchived, currentRevision,
          selectedRevision: rollbackIntent?.revision ?? 0,
          expectedRevision: rollbackIntent?.expectedRevision ?? 0,
          availableRevisions: revisionNumbers, busy: rollbackMutation.isPending || rollbackInFlight.current,
        })}
        onConfirm={confirmRollback}
      />

      <ConsoleConfirmDialog
        open={cleanupIntent !== null}
        onOpenChange={next => { if (!next && !cleanupBusy) setCleanupIntent(null); }}
        title="清除工作流历史版本？"
        description={cleanupIntent && <RevisionCleanupScope preview={cleanupIntent.preview} />}
        confirmText={`确认清除 ${cleanupIntent?.preview.removable_revisions.length ?? 0} 个版本`}
        role="alertdialog" busy={cleanupBusy} disabled={!allowCleanup}
        launcher={cleanupButton} returnFocusFallback={() => cleanupSummary.current}
        onConfirm={confirmCleanup}
      />
    </>
  );
};
