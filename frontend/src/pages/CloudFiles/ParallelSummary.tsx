import { useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { AlertTriangle, CheckCircle2, CircleHelp, Layers, SlidersHorizontal, TrendingUp, X } from 'lucide-react';
import { Link } from 'react-router-dom';

import type { CloudTransfer } from '../../api/cloudFiles';
import type { PikParallel } from '../../api/pikpak';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { transferName } from './presentation';
import { pikRunning } from './parallelPresentation';

export function DownloadSettingsLink() {
  return (
    <Link to="/settings#pikpak" className="pc-link" title="调整 PikPak 下载并发">
      <SlidersHorizontal size={14} />
      下载设置
    </Link>
  );
}

export const adjustmentLabels: Record<PikParallel['stage'], string> = {
  normal: '自动调节已开启',
  draining: '正在降低并发',
  limited: '已降低并发',
  recovering: '逐步恢复',
  restored: '已恢复',
};

/** The backend owns limits. In-flight downloads can exceed new settings while draining. */
export function Limits({ state, explain }: { state: PikParallel; explain: () => void }) {
  const items = [
    ['运行任务', state.active_tasks, Math.max(state.tasks, state.active_tasks)],
    ['下载文件', state.active_files, Math.max(state.effective_files, state.active_files)],
    ['单文件连接', state.streams, 0],
  ] as const;
  return (
    <button type="button" className="pc-limits" onClick={explain} aria-label="查看并发分配说明">
      {items.map(([title, num, max]) => (
        <span className="pc-limit" key={title}>
          <span className="pc-limit-label">
            {title}
            {!max && <CircleHelp size={12} />}
          </span>
          <strong>
            {!max && <em>最多</em>}
            {num}
            {max ? <small> / {max}</small> : <small> 条</small>}
          </strong>
        </span>
      ))}
    </button>
  );
}

export function AdjustmentNotice({ state, feedback }: { state: PikParallel; feedback?: string }) {
  const { stage, reason, active_files: used, effective_files: cap, files } = state;
  if (stage === 'normal') {
    return feedback ? (
      <div className="pc-notice" role="status">
        <CheckCircle2 size={16} />
        <div>{feedback}</div>
      </div>
    ) : null;
  }
  const warn = stage === 'limited' || stage === 'draining';
  const cause = reason === 'timeout' ? '连续连接超时' : reason === 'limit' ? 'PikPak 限流' : '并发上限调整';
  const messages = {
    draining: [
      (reason === 'limit' ? '检测到限流' : cause) + '，暂停启动新文件',
      '正在下载的 ' + used + ' 个文件继续，随后降至 ' + cap + ' 个并发。',
    ],
    limited: [cause + '，已降低并发', '文件并发从 ' + files + ' 降至 ' + cap + '，网络稳定后自动恢复。'],
    recovering: ['网络好转，正在逐步恢复', '文件并发已升至 ' + cap + '，稳定后恢复至 ' + files + '。'],
    restored: ['网络已稳定，并发已恢复', '已恢复到设置的上限，最多同时下载 ' + files + ' 个文件。'],
  };
  const Icon = warn ? AlertTriangle : stage === 'restored' ? CheckCircle2 : TrendingUp;
  const [title, message] = messages[stage];
  return (
    <div role="status" className={'pc-notice' + (warn ? ' warn' : '')}>
      <Icon size={16} />
      <div>
        <strong>{title}</strong>
        <p>{message}</p>
      </div>
    </div>
  );
}

export function AllocationDialog({
  state,
  tasks,
  close,
}: {
  state: PikParallel;
  tasks: CloudTransfer[];
  close: () => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const { effective_files: cap, active_files: used, streams } = state;
  return (
    <Dialog.Root
      open
      onOpenChange={(value) => {
        if (!value) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-cloud-copy-overlay" />
        <Dialog.Content
          className="nfc-v2-dialog nfc-cloud-copy-dialog pp-modal pc-explain"
          data-copy-step="review"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            title.current?.focus();
          }}
        >
          <header className="nfc-cloud-copy-header">
            <div className="nfc-cloud-copy-title">
              <span>
                <Layers size={18} />
              </span>
              <div>
                <Dialog.Title ref={title} tabIndex={-1}>
                  文件如何分配
                </Dialog.Title>
                <Dialog.Description>所有 PikPak 任务共享同时下载的文件数。</Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="nfc-v2-dialog-close" aria-label="关闭分配说明">
                <X size={18} />
              </button>
            </Dialog.Close>
          </header>
          <div className="pc-ex-body">
            <div className="pc-ex-total">
              <span>{cap < used ? '调整后可同时下载' : '当前可同时下载'}</span>
              <b>{cap} 个文件</b>
            </div>
            <div className="pc-distrib" data-large={tasks.length > 3}>
              {tasks.map((task, i) => {
                const running = pikRunning(task);
                return (
                  <div key={task.id} style={{ flex: running.length || 1 }} data-num={i % 2}>
                    <span title={transferName(task)}>
                      {transferName(task)} · {running.length}
                    </span>
                    <div>
                      {running.map((f) => (
                        <i key={f.name} title={f.name} />
                      ))}
                    </div>
                  </div>
                );
              })}
              {cap > used && (
                <div style={{ flex: Math.min(6, cap - used) }}>
                  <span>空闲 · {cap - used}</span>
                  <div>
                    <i style={{ background: 'var(--studio-line)' }} />
                  </div>
                </div>
              )}
            </div>
            <p>多个任务轮流分配空位。只有一个任务时，它可以用满全部 {cap} 个名额。新任务不会打断已开始的文件。</p>
            <p className="pc-ex-adjust">
              {state.auto
                ? '自动调节已开启。遇到限流或连续超时，先减少同时下载的文件，网络稳定后逐个恢复。'
                : '自动调节已关闭。遇到限流或超时时，仍按设置的上限调度。'}
            </p>
            <div className="pc-ex-math">
              <strong>
                {cap < used && '调整后'}最多 {cap * streams} 条下载连接
              </strong>
              <span>
                {cap} 个文件 × 每个文件最多 {streams} 条连接
              </span>
              <small>小文件可能只用一条连接。实际连接数和速度取决于文件大小与网络情况。</small>
            </div>
          </div>
          <div className="pp-modal-actions">
            <DownloadSettingsLink />
            <ConsoleButton variant="primary" onClick={close}>
              知道了
            </ConsoleButton>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
