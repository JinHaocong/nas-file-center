import React, { useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { tasksApi } from '../../api/tasks';
import { isDemo } from '../../api/request';
import type { TerminalTaskStatus } from '../../types/task';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleCheckbox } from '../ui/ConsoleCheckbox';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { useConsoleToast } from '../ui/ConsoleToast';
import { forgetMediaTasks, formatMediaCleanupFeedback, formatReportCleanupFeedback } from './task_cleanup';
import { MediaCleanupFields, useMediaCleanupOptions } from './MediaCleanupFields';
import { useAuth } from '../../contexts/AuthContext';

interface Props { compact?: boolean; onCleaned?: () => void; }

const TERMINAL_OPTIONS: { label: string; value: TerminalTaskStatus }[] = [
  { label: '已完成', value: 'completed' },
  { label: '已失败', value: 'failed' },
  { label: '已取消', value: 'cancelled' },
];

export const TaskHistoryCleanupModal: React.FC<Props> = ({ compact = false, onCleaned }) => {
  const [open, setOpen] = useState(false);
  const [selectedStatuses, setSelectedStatuses] = useState<TerminalTaskStatus[]>([
    'completed', 'failed', 'cancelled',
  ]);
  // Synchronous guard closes the gap before React Query commits isPending.
  const submitting = useRef(false);
  // Controlled Radix Dialog has no Dialog.Trigger; save the actual launcher before autofocus.
  const returnFocusTarget = useRef<HTMLElement | null>(null);
  const closingSheet = useRef(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const demo = isDemo();
  const cleanupOptions = useMediaCleanupOptions();
  const toast = useConsoleToast();
  const { data: visibleTotals, isFetching: totalsLoading, isError: totalsError } = useQuery({
    queryKey: ['taskCleanupVisibleTotals', user?.id, user?.role],
    enabled: compact && open,
    retry: false,
    queryFn: () => Promise.all(TERMINAL_OPTIONS.map(async option => {
      const params = { page: 1, pageSize: 1, status: option.value };
      if (!demo) return (await tasksApi.listTasks(params)).total;
      const [scans, executions] = await Promise.all(['media-dedupe-scan', 'media-dedupe-execute'].map(
        jobType => tasksApi.listTasks({ ...params, jobType })));
      return scans.total + executions.total;
    })),
  });

  const handleOpen = (event?: React.MouseEvent<HTMLButtonElement>) => {
    if (submitting.current) return;
    closingSheet.current = false;
    cleanupOptions.reset();
    event?.currentTarget.focus({ preventScroll: true });
    setSelectedStatuses(compact ? ['completed'] : ['completed', 'failed', 'cancelled']);
    setOpen(true);
  };

  const cleanupMutation = useMutation({
    mutationFn: (statuses: TerminalTaskStatus[]) => user?.role === 'admin'
      ? tasksApi.clearTaskHistory(statuses, cleanupOptions.selected)
      : tasksApi.clearTaskHistory(statuses),
    onSuccess: async res => {
      if (res.media_cleanup?.scan_count) forgetMediaTasks(queryClient);
      const feedback = [
        res.media_cleanup?.job_count === res.deleted_count ? '' : `已清理 ${res.deleted_count} 个历史任务`,
        formatReportCleanupFeedback(res.report_cleanup), formatMediaCleanupFeedback(res.media_cleanup, cleanupOptions.selected),
        demo ? '演示仅清理智能媒体去重任务' : '',
      ].filter(Boolean).join('。');
      if (res.media_cleanup?.skipped_count) toast.info(feedback);
      else toast.success(feedback);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tasksList'] }),
        queryClient.invalidateQueries({ queryKey: ['tasksFilterEstimate'] }),
        queryClient.invalidateQueries({ queryKey: ['taskCleanupVisibleTotals'], refetchType: 'none' }),
        queryClient.invalidateQueries({ queryKey: ['recentTasks'] }),
        queryClient.invalidateQueries({ queryKey: ['taskDetail'] }),
        queryClient.invalidateQueries({ queryKey: ['taskLogs'] }),
        queryClient.invalidateQueries({ queryKey: ['organizerReports'] }),
      ]);
      closingSheet.current = compact && Boolean(onCleaned);
      setOpen(false);
      onCleaned?.();
    },
    onError: (err: Error) => {
      toast.error(err.message || '清理历史任务失败');
    },
  });

  const toggle = (status: TerminalTaskStatus, checked: boolean) => {
    if (submitting.current || cleanupMutation.isPending) return;
    setSelectedStatuses(previous => checked
      ? [...previous.filter(item => item !== status), status]
      : previous.filter(item => item !== status));
  };

  const closeSafely = () => {
    if (!submitting.current && !cleanupMutation.isPending) setOpen(false);
  };
  const handleConfirm = async () => {
    if (submitting.current || cleanupMutation.isPending || selectedStatuses.length === 0) return;
    // A stable snapshot, restricted to terminal statuses, prevents async selection drift.
    const selected = TERMINAL_OPTIONS.map(option => option.value)
      .filter(status => selectedStatuses.includes(status));
    if (selected.length === 0) return;
    submitting.current = true;
    try {
      await cleanupMutation.mutateAsync(selected);
    } catch {
      // onError already reports errors; keep the dialog open to allow explicit retry.
    } finally {
      submitting.current = false;
    }
  };

  return (
    <>
      <ConsoleButton variant="danger"
        aria-label={compact ? '清理历史' : undefined}
        leadingIcon={<ConsoleIcon name={compact ? 'trash' : 'archive'} size={16} />} onClick={handleOpen}>
        {compact ? '清理历史任务' : '清理历史'}
        {compact && <ConsoleIcon name="chevron-right" size={13} className="nfc-task-maintenance-chevron" />}
      </ConsoleButton>
      <Dialog.Root open={open} onOpenChange={next => {
        if (!cleanupMutation.isPending && !submitting.current) setOpen(next);
      }}>
        <Dialog.Portal>
          <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-v2-confirm-overlay" />
          <Dialog.Content
            className={'nfc-v2-dialog nfc-v2-history-dialog nfc-overlay-modal nfc-history-cleanup-modal nfc-task-history-cleanup-modal nfc-maintenance-dialog' +
              (compact ? ' nfc-task-history-cleanup-compact' : '')}
            aria-busy={cleanupMutation.isPending || undefined}
            onOpenAutoFocus={event => {
              const active = document.activeElement;
              returnFocusTarget.current = active instanceof HTMLElement && active !== document.body
                ? active : null;
              if (cancelButton.current && !cancelButton.current.disabled) {
                event.preventDefault();
                cancelButton.current.focus({ preventScroll: true });
              }
            }}
            onCloseAutoFocus={event => {
              const target = returnFocusTarget.current;
              returnFocusTarget.current = null;
              // The closing sheet returns focus to the filter button outside both portals.
              if (closingSheet.current) {
                event.preventDefault();
                return;
              }
              // The task ledger can refresh/remove or disable the launcher.
              // Only restore a still-connected, enabled target; otherwise keep Radix fallback.
              if (target?.isConnected && !target.matches(':disabled')) {
                event.preventDefault();
                target.focus({ preventScroll: true });
              }
            }}
            onEscapeKeyDown={event => { if (cleanupMutation.isPending || submitting.current) event.preventDefault(); }}
            onKeyDown={event => {
              // On phones this dialog opens from the toolbar Sheet, and Radix can still
              // treat that Sheet as the top Escape layer. The Sheet ignores an Escape
              // that starts in here, so close this dialog directly.
              if (event.key !== 'Escape' || cleanupMutation.isPending || submitting.current) return;
              event.stopPropagation();
              setOpen(false);
            }}
            onPointerDownOutside={event => event.preventDefault()}
          >
            <header className="nfc-v2-dialog-heading">
              <span className="nfc-v2-dialog-icon is-danger">
                <ConsoleIcon name={compact ? 'trash' : 'shield-check'} size={20} />
              </span>
              <div>
                <Dialog.Title>清理任务历史</Dialog.Title>
                <Dialog.Description className={compact ? 'nfc-task-visually-hidden' : 'nfc-maintenance-subtitle'}>
                  清理选中终态的任务记录和可安全回收的智能整理报告。
                </Dialog.Description>
              </div>
              <button type="button" className="nfc-v2-dialog-close"
                disabled={cleanupMutation.isPending} aria-label="关闭历史清理窗口"
                onClick={closeSafely}><ConsoleIcon name="x" size={18} /></button>
            </header>

            <div className="nfc-v2-history-body nfc-history-cleanup-stack">
              <div className="nfc-v2-history-warning" role="note">
                <ConsoleIcon name="shield-check" size={18} />
                <div><strong>{demo ? '演示仅清理智能媒体去重任务，其他示例任务会保留。' :
                    '清理所有分页中符合所选状态的任务。'}</strong>
                  <p>媒体文件、隔离区、回收站和还原资料会保留。</p>
                </div>
              </div>

              <fieldset className="nfc-v2-history-statuses">
                <legend>{compact ? '选择状态 · 当前可见记录' : '选择任务状态'}</legend>
                {TERMINAL_OPTIONS.map((option, index) => (
                  <label key={option.value}>
                    <ConsoleCheckbox value={option.value}
                      checked={selectedStatuses.includes(option.value)}
                      disabled={cleanupMutation.isPending}
                      onCheckedChange={checked => toggle(option.value, checked)} />
                    <span>{option.label}</span>
                    {compact && <small className="nfc-task-cleanup-visible-count">
                      {!totalsLoading && !totalsError && visibleTotals ? `${visibleTotals[index].toLocaleString()} 条` : '—'}
                    </small>}
                  </label>
                ))}
              </fieldset>

              {user?.role === 'admin' && <MediaCleanupFields allStatuses={selectedStatuses.length === TERMINAL_OPTIONS.length}
                options={cleanupOptions} busy={cleanupMutation.isPending} />}
              <section className="nfc-v2-history-impacts" aria-label="影响与安全说明">
                <strong>清理影响</strong>
                <ul className="nfc-history-cleanup-list">
                  {user?.role === 'admin' && <>
                    <li>媒体去重按整次扫描清理，删除结果、复核选择、计划及日志。</li>
                    <li>关联任务须全部符合所选状态。待核对的回收任务会跳过。</li>
                  </>}
                  {!demo && <li>{user?.role === 'admin' ? '可回收的整理报告会排队清理，审计记录会保留。'
                    : '智能媒体去重任务、整理报告和审计记录会保留。'}</li>}
                </ul>
              </section>
            </div>

            <footer className="nfc-v2-confirm-actions">
              <span className="nfc-maintenance-selection" role="status">
                {selectedStatuses.length ? `已选 ${selectedStatuses.length} 种状态` : '请选择要清理的状态'}
              </span>
              <ConsoleButton ref={cancelButton} disabled={cleanupMutation.isPending}
                onClick={closeSafely}>取消</ConsoleButton>
              <ConsoleButton variant="danger"
                disabled={selectedStatuses.length === 0 || cleanupMutation.isPending}
                loading={cleanupMutation.isPending} onClick={() => { void handleConfirm(); }}>
                确认清理
              </ConsoleButton>
            </footer>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
};
