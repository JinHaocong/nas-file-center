import React, { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleConfirmDialog } from '../ui/ConsoleConfirmDialog';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { useConsoleToast } from '../ui/ConsoleToast';

import { tasksApi } from '../../api/tasks';
import { useAuth } from '../../contexts/AuthContext';
import { taskTypeLabel } from '../../utils/taskTypeLabel';
import {
  forgetMediaTasks, formatMediaCleanupFeedback, formatReportCleanupFeedback, getTaskDeleteAvailability, isMediaDedupeTask,
} from './task_cleanup';
import { MediaCleanupFields, useMediaCleanupOptions } from './MediaCleanupFields';
import { taskClockLabel } from './task_utils';

import type { TaskDetail, TaskItem } from '../../types/task';

interface Props {
  task: TaskItem | TaskDetail;
  onSuccess?: () => void;
  size?: 'small' | 'middle';
  type?: 'link' | 'text' | 'default' | 'primary';
  danger?: boolean;
  iconOnly?: boolean;
  record?: boolean;
  disabled?: boolean;
  onConfirmOpenChange?: (open: boolean) => void;
}

/** Delete the task and invalidate views that include its references. */
export const TaskDeleteButton: React.FC<Props> = ({
  task, onSuccess, size = 'middle', type = 'default', danger = true, iconOnly = false, record = false, disabled = false, onConfirmOpenChange,
}) => {
  const queryClient = useQueryClient();
  const toast = useConsoleToast();
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const deleteInFlight = useRef(false);
  const media = isMediaDedupeTask(task.job_type);
  const cleanupOptions = useMediaCleanupOptions();
  const availability = disabled ? { enabled: false, reason: '任务记录暂未更新，请重试刷新' }
    : media && user?.role !== 'admin' ? { enabled: false, reason: '仅管理员可清理智能媒体去重任务' }
    : getTaskDeleteAvailability(task);

  /** Keep the containing sheet out of the tab order while confirmation is open. */
  function changeConfirmation(next: boolean) {
    if (next) cleanupOptions.reset();
    setOpen(next);
    onConfirmOpenChange?.(next);
  }

  const deleteMutation = useMutation({
    mutationFn: () => media ? tasksApi.deleteTask(task.id, cleanupOptions.selected) : tasksApi.deleteTask(task.id),
    onSuccess: async result => {
      if (media) forgetMediaTasks(queryClient);
      const message = formatMediaCleanupFeedback(result.media_cleanup, cleanupOptions.selected) || `任务 #${task.id} 已从列表移除`;
      const feedback = formatReportCleanupFeedback(result.report_cleanup);
      toast.success(feedback ? `${message}，${feedback}` : message);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tasksList'] }),
        queryClient.invalidateQueries({ queryKey: ['recentTasks'] }),
        queryClient.invalidateQueries({ queryKey: ['organizerReports'] }),
        queryClient.invalidateQueries({ queryKey: ['taskCleanupVisibleTotals'], refetchType: 'none' }),
      ]);
      queryClient.removeQueries({ queryKey: ['taskDetail', String(task.id)] });
      queryClient.removeQueries({ queryKey: ['taskLogs', String(task.id)] });
      changeConfirmation(false);
      onSuccess?.();
    },
    onError: async (err: Error) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['tasksList'] }),
        queryClient.invalidateQueries({ queryKey: ['recentTasks'] }),
      ]);
      toast.error(err.message || '删除任务失败');
    },
  });

  /** Lock confirmation synchronously so repeated taps issue only one deletion. */
  const confirmDelete = async () => {
    // Acquire the lock synchronously, before React Query's pending state rerenders.
    if (!availability.enabled || deleteMutation.isPending || deleteInFlight.current) return;
    deleteInFlight.current = true;
    try {
      await deleteMutation.mutateAsync();
    } catch {
      // onError already owns the toast and task-list invalidation.
    } finally {
      deleteInFlight.current = false;
    }
  };

  return (
    <>
      <span title={!availability.enabled ? availability.reason || undefined : iconOnly ? '删除任务' : undefined}>
        <ConsoleButton
          ref={launcher}
          size={size === 'small' ? 'sm' : 'md'}
          variant={record || type === 'link' || type === 'text' ? 'ghost' : danger ? 'danger' : 'secondary'}
          className={record ? 'nfc-task-delete-record' : undefined}
          leadingIcon={<ConsoleIcon name={record ? 'trash' : 'archive'} size={15} />}
          disabled={!availability.enabled || deleteMutation.isPending}
          loading={deleteMutation.isPending}
          aria-label={record ? '删除任务记录' : '删除任务 #' + task.id}
          onClick={event => {
            if (!availability.enabled || deleteMutation.isPending || deleteInFlight.current) return;
            event.currentTarget.focus({ preventScroll: true });
            changeConfirmation(true);
          }}
        >{iconOnly ? null : record ? '删除任务记录' : '删除'}</ConsoleButton>
      </span>
      <ConsoleConfirmDialog
        open={open}
        onOpenChange={next => { if (!deleteMutation.isPending && !deleteInFlight.current) changeConfirmation(next); }}
        launcher={launcher}
        title={media ? '清理本次媒体扫描？' : record ? '删除任务记录' : '确认删除任务 #' + task.id + '？'}
        role={record || media ? 'alertdialog' : undefined}
        className={record ? 'nfc-task-record-confirm' : undefined}
        icon={record ? <ConsoleIcon name="trash" size={17} /> : undefined}
        confirmIcon={record ? <ConsoleIcon name="trash" size={15} /> : undefined}
        description={media ? <>
          <div className="nfc-media-cleanup-scope">
            <strong>{taskTypeLabel(task.job_type)} #{task.id}</strong>
            <p>将删除本次扫描和关联任务的记录、结果、复核选择、计划及日志。</p>
            <p>媒体文件、隔离区、回收站和还原资料会保留。</p>
          </div>
          <MediaCleanupFields options={cleanupOptions} busy={deleteMutation.isPending} />
        </> : record ? <>
          <strong>{taskTypeLabel(task.job_type)}{task.finished_at && ' · ' + taskClockLabel(task.finished_at)}</strong>
          <p>删除这条任务记录和可回收的报告。已整理的文件会保留。</p>
        </> :
          <dl className="nfc-maintenance-impact nfc-maintenance-impact-list">
            <div><dt>移除任务</dt><dd>任务将从列表移除，可安全回收的智能整理报告会排队清理。</dd></div>
            <div><dt>保留内容</dt><dd>恢复所需资料、NAS 媒体文件和 Audit 审计记录会保留。</dd></div>
          </dl>
        }
        confirmText={media ? '清理本次扫描' : record ? '删除记录' : '确认删除'}
        onConfirm={() => { void confirmDelete(); }}
        busy={deleteMutation.isPending}
        disabled={!availability.enabled || deleteMutation.isPending}
        danger
      />
    </>
  );
};
