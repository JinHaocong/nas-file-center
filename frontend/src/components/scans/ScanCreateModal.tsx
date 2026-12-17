import React, { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { scansApi } from '../../api/domain';
import { DirectoryPicker } from '../DirectoryPicker';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleCheckbox } from '../ui/ConsoleCheckbox';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { useConsoleToast } from '../ui/ConsoleToast';
import {
  type ScanCreateValues, validateScanCreateValues, toScanCreatePayload,
} from './scan_create';

interface Props { open: boolean; onClose: () => void; }

const emptyValues = (): ScanCreateValues => ({
  name: 'Scan-' + new Date().toISOString().slice(0, 10),
  roots: [],
  isolate: false,
  minSize: '',
  namePatternsText: '',
  excludePatternsText: '',
});

/**
 * Native form and Radix overlay: nested DirectoryPicker now shares Radix focus management.
 */
export const ScanCreateModal: React.FC<Props> = ({ open, onClose }) => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useConsoleToast();
  const [values, setValues] = useState<ScanCreateValues>(emptyValues);
  const [validationError, setValidationError] = useState<string | null>(null);
  // Synchronous single-flight guard: closes the gap before React Query renders isPending.
  const submitting = useRef(false);
  const nameField = useRef<HTMLInputElement>(null);
  // This controlled Radix modal has no Dialog.Trigger: remember its real launcher.
  const returnFocusTarget = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) {
      setValues(emptyValues());
      setValidationError(null);
    }
  }, [open]);

  const createMutation = useMutation({
    mutationFn: (request: ReturnType<typeof toScanCreatePayload>) =>
      scansApi.createScan(request),
    onSuccess: res => {
      toast.success('扫描任务已加入后台队列');
      setValues(emptyValues());
      setValidationError(null);
      onClose();
      queryClient.invalidateQueries({ queryKey: ['scansList'] });
      queryClient.invalidateQueries({ queryKey: ['tasksList'] });
      queryClient.invalidateQueries({ queryKey: ['recentTasks'] });
      navigate('/scans/' + res.scan_job_id);
    },
    onError: (err: Error) => {
      const message = err.message || '创建扫描失败';
      setValidationError(message);
      toast.error(message);
    },
  });

  const close = () => {
    if (createMutation.isPending || submitting.current) return;
    setValidationError(null);
    onClose();
  };

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createMutation.isPending || submitting.current) return;
    const failure = validateScanCreateValues(values);
    if (failure) {
      setValidationError(failure);
      return;
    }
    // Freeze the validated input before awaiting any asynchronous work.
    const payload = toScanCreatePayload(values);
    submitting.current = true;
    setValidationError(null);
    try {
      await createMutation.mutateAsync(payload);
    } catch {
      // Existing mutation.onError renders the error and toast; allow explicit retry.
    } finally {
      submitting.current = false;
    }
  };

  const update = <K extends keyof ScanCreateValues,>(key: K, value: ScanCreateValues[K]) => {
    if (createMutation.isPending || submitting.current) return;
    setValues(current => ({ ...current, [key]: value }));
    setValidationError(null);
  };

  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-v2-scan-create-overlay" />
        <Dialog.Content className="nfc-form-modal nfc-overlay-modal nfc-scan-create-modal nfc-v2-scan-create-modal"
          data-form-dialog aria-busy={createMutation.isPending || undefined}
          onOpenAutoFocus={event => {
            const active = document.activeElement;
            returnFocusTarget.current = active instanceof HTMLElement && active !== document.body
              ? active : null;
            if (!nameField.current) return;
            event.preventDefault();
            nameField.current.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={event => {
            const target = returnFocusTarget.current;
            returnFocusTarget.current = null;
            // A route change or refreshed scan list may remove/disable the opener.
            // In that case preserve Radix's normal fallback instead of forcing focus.
            if (target?.isConnected && !target.matches(':disabled')) {
              event.preventDefault();
              target.focus();
            }
          }}
          onEscapeKeyDown={event => { if (createMutation.isPending || submitting.current) event.preventDefault(); }}
          onPointerDownOutside={event => event.preventDefault()}>
          <header className="nfc-v2-scan-create-header" data-form-dialog-header>
            <Dialog.Title>新建 fclones 精确扫描任务</Dialog.Title>
            <Dialog.Description>创建扫描任务并在后台执行，选择路径仍受 ALLOWED_ROOTS 约束。</Dialog.Description>
            <button type="button" aria-label="关闭新建扫描"
              className="nfc-v2-scan-create-close"
              disabled={createMutation.isPending} onClick={close}>
              <ConsoleIcon name="x" size={18} />
            </button>
          </header>
          <form className="nfc-v2-scan-create-form" onSubmit={submit}>
            <div data-form-dialog-body>
              <div className="nfc-v2-scan-create-field">
                <label htmlFor="nfc-scan-name">任务名称</label>
                <input ref={nameField} id="nfc-scan-name" type="text" required
                  autoComplete="off" placeholder="例如：电影库与备份盘跨盘查重"
                  value={values.name} disabled={createMutation.isPending}
                  onChange={event => update('name', event.target.value)} />
              </div>
              <div className="nfc-v2-scan-create-field" role="group" aria-labelledby="nfc-scan-roots-label">
                <span className="nfc-v2-scan-create-label" id="nfc-scan-roots-label">待扫描根目录</span>
                <DirectoryPicker multiple disabled={createMutation.isPending}
                  value={values.roots}
                  onChange={next => update('roots', Array.isArray(next)
                    ? next.map(String) : String(next || '').split('\n').map(v => v.trim()).filter(Boolean))}
                  placeholder="点击选择或添加待扫描目录..." />
                <p className="nfc-v2-scan-create-hint" aria-live="polite">
                  {values.roots.length ? `已选择 ${values.roots.length} 个目录。` : '请至少选择一个目录。'}
                  路径必须位于 ALLOWED_ROOTS 白名单内。
                </p>
              </div>
              <label className="nfc-v2-scan-create-switch">
                <ConsoleCheckbox checked={values.isolate} disabled={createMutation.isPending}
                  onCheckedChange={checked => update('isolate', checked)} />
                <span>
                  <strong>跨目录隔离模式 (Isolate / A-B)</strong>
                  <small>仅报告跨越不同输入根目录的重复组，不报告单根目录内部重复。</small>
                </span>
              </label>
              <fieldset className="nfc-scan-filter-fields">
                <legend>文件过滤</legend>
                <div className="nfc-v2-scan-create-field">
                  <label htmlFor="nfc-scan-min-size">最小文件大小</label>
                  <input id="nfc-scan-min-size" type="text"
                    placeholder="例如：100M、1G；留空不限制"
                    value={values.minSize} disabled={createMutation.isPending}
                    onChange={event => update('minSize', event.target.value)} />
                </div>
                <div className="nfc-v2-scan-create-patterns">
                  <div className="nfc-v2-scan-create-field">
                    <label htmlFor="nfc-scan-include">包含的文件名模式（每行一个）</label>
                    <textarea id="nfc-scan-include" rows={3} placeholder={'*.mp4\n*.mkv'}
                      value={values.namePatternsText} disabled={createMutation.isPending}
                      onChange={event => update('namePatternsText', event.target.value)} />
                  </div>
                  <div className="nfc-v2-scan-create-field">
                    <label htmlFor="nfc-scan-exclude">排除的文件名模式（每行一个）</label>
                    <textarea id="nfc-scan-exclude" rows={3} placeholder={'*.part\n*.tmp'}
                      value={values.excludePatternsText} disabled={createMutation.isPending}
                      onChange={event => update('excludePatternsText', event.target.value)} />
                  </div>
                </div>
              </fieldset>
              {validationError && <div className="nfc-v2-scan-create-error" role="alert">{validationError}</div>}
              <div className="nfc-v2-scan-create-note">
                <ConsoleIcon name="shield-check" size={16} />
                扫描仅读取目录并生成结果快照；后续文件修改需要单独的 Plan 安全流程。
              </div>
            </div>
            <footer className="nfc-v2-scan-create-actions" data-form-dialog-actions>
              <ConsoleButton disabled={createMutation.isPending} onClick={close}>取消</ConsoleButton>
              <ConsoleButton type="submit" variant="primary" loading={createMutation.isPending}
                leadingIcon={<ConsoleIcon name="file-search" size={16} />}>开始扫描</ConsoleButton>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
