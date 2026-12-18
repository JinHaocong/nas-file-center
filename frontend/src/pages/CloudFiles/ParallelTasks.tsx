import { useState, type ReactNode } from 'react';
import {
  CheckCircle2,
  ChevronRight,
  Clock3,
  File,
  FileArchive,
  Film,
  Folder,
  FolderOpen,
  Image,
  Info,
  Music2,
} from 'lucide-react';
import { Link } from 'react-router-dom';

import type { CloudTransfer, CloudTransferFile } from '../../api/cloudFiles';
import type { PikParallel } from '../../api/pikpak';
import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { compactBytes, percent, pikDestination, pikRunning, rate } from './parallelPresentation';
import { describeCloudFile, isPikWaiting, statusLabel, transferName } from './presentation';

const pageSize = 30;

// The card already names the selected folder. Keep nested paths and the original tooltip.
function relativeName(task: CloudTransfer, name: string) {
  const prefix = task.is_directory && task.names.length === 1 ? task.names[0] + '/' : '';
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function icon(name: string) {
  const kind = describeCloudFile(name).icon;
  return kind === 'play'
    ? Film
    : kind === 'image'
      ? Image
      : kind === 'activity'
        ? Music2
        : kind === 'archive'
          ? FileArchive
          : File;
}

function Progress({ task }: { task: Pick<CloudTransfer, 'progress'> }) {
  const value = percent(task.progress);
  return value === null ? null : (
    <div
      className="pc-progress"
      role="progressbar"
      aria-label="复制进度"
      aria-valuenow={value}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <i style={{ width: value + '%' }} />
    </div>
  );
}

function ProgressLine({ task }: { task: CloudTransfer }) {
  const value = percent(task.progress);
  return value === null ? null : (
    <div className="pc-bar">
      <Progress task={task} />
      <strong>{value}%</strong>
    </div>
  );
}

function counts(task: CloudTransfer) {
  return {
    total: task.total_files ?? (task.files.length || null),
    done: task.completed_files ?? task.files.filter((f) => f.status === 'completed').length,
  };
}

function targetLink(task: CloudTransfer) {
  return task.status === 'completed' && task.destination_directory ? (
    <Link className="pc-link" to={'/dashboard?' + new URLSearchParams({ directory: task.destination_directory })}>
      <FolderOpen size={14} />
      打开目录
    </Link>
  ) : null;
}

export function RunningTask({ task, more }: { task: CloudTransfer; more: () => void }) {
  const running = pikRunning(task);
  const { total, done } = counts(task);
  const name = transferName(task);
  return (
    <article className="pc-job">
      <button type="button" className="pc-row-link" onClick={more} aria-label={'查看' + name + '的下载详情'}>
        <span className="pc-folder">
          <Folder size={17} />
        </span>
        <span className="pc-naming">
          <strong title={name}>{name}</strong>
          <small>{total == null ? '正在读取文件清单' : done + ' / ' + total + ' 个文件已完成'}</small>
        </span>
        <span className="pc-right">
          <b>{rate(task.speed)}</b>
          <small>
            {task.status === 'cancel_requested'
              ? '取消中'
              : running.length
                ? running.length + ' 个下载中'
                : task.status === 'queued'
                  ? '正在获取下载链接'
                  : '等待文件名额'}
          </small>
        </span>
        <ChevronRight size={15} />
      </button>
      <ProgressLine task={task} />
      {!!running.length && (
        <div className="pc-subfiles">
          {running.map((f) => {
            const Icon = icon(f.name);
            const value = percent(f.progress);
            return (
              <button type="button" className="pc-file" key={f.name} onClick={more}>
                <Icon size={13} />
                <span title={f.name}>{relativeName(task, f.name)}</span>
                <b>{value === null ? '准备中' : value + '%'}</b>
                <small>{rate(f.speed)}</small>
              </button>
            );
          })}
        </div>
      )}
    </article>
  );
}

export function ActiveSummary({ tasks, view }: { tasks: CloudTransfer[]; view: (id: string) => void }) {
  if (!tasks.length) return null;
  return (
    <div className="pc-running-under">
      <div>
        <strong>正在下载</strong>
        <span>{tasks.length} 个任务</span>
      </div>
      {tasks.map((task) => {
        const value = percent(task.progress);
        return (
          <button type="button" key={task.id} onClick={() => view(task.id)}>
            <Folder size={14} />
            <span>{transferName(task)}</span>
            <Progress task={task} />
            <span>{value === null ? '准备中' : value + '%'}</span>
            <ChevronRight size={13} />
          </button>
        );
      })}
    </div>
  );
}

export function WaitingTask({
  task,
  state,
  cancel,
  more,
  retry,
  remove,
  removeDisabled,
}: {
  task: CloudTransfer;
  state: PikParallel;
  cancel: () => void;
  more: () => void;
  retry?: ReactNode;
  /** Finished tasks only: asks for the same confirmation as the detail view. */
  remove?: () => void;
  removeDisabled?: boolean;
}) {
  const waiting = isPikWaiting(task);
  const name = transferName(task);
  const { total } = counts(task);
  const summary = (
    <>
      <span className="pc-folder">{waiting ? <Clock3 size={17} /> : <Folder size={17} />}</span>
      <span className="pc-naming">
        <strong title={name}>{name}</strong>
        <small>
          {total == null ? task.names.length + ' 个选中项' : total + ' 个文件'}
          {task.total_bytes != null && ' · ' + compactBytes(task.total_bytes)}
        </small>
      </span>
      <span className="pc-status">
        {waiting ? '排队第 ' + task.queue_position + ' 位' : statusLabel[task.status]}
      </span>
    </>
  );
  return (
    <article className="pc-job pc-wait">
      {waiting ? (
        <>
          <div className="pc-row-link">{summary}</div>
          <div className="pc-why">
            <Info size={15} />
            <p>
              {state.active_tasks >= state.tasks
                ? '已达到 ' + state.tasks + ' 个并发任务的上限。'
                : state.active_files >= state.effective_files
                  ? '文件下载名额已用完。'
                  : '任务已进入队列。'}
              有空位后将按提交顺序自动开始。
            </p>
          </div>
          <div className="pc-wait-action">
            <span>目标　{pikDestination(task)}</span>
            {task.can_cancel && (
              <ConsoleButton size="sm" variant="ghost" onClick={cancel}>
                取消排队
              </ConsoleButton>
            )}
          </div>
        </>
      ) : (
        <>
          <button type="button" className="pc-row-link" onClick={more} aria-label={'查看' + name + '的传输记录'}>
            {summary}
            <ChevronRight size={14} />
          </button>
          {task.error && <p className="pc-error">{task.error}</p>}
          <div className="pc-wait-action">
            <span>{pikDestination(task)}</span>
            <span className="pc-wait-buttons">
              {targetLink(task)}
              {retry}
              {remove && (
                <ConsoleButton
                  size="sm"
                  variant="ghost"
                  className="pc-remove"
                  disabled={removeDisabled}
                  leadingIcon={<ConsoleIcon name="trash" size={14} />}
                  onClick={remove}
                >
                  删除记录
                </ConsoleButton>
              )}
            </span>
          </div>
        </>
      )}
    </article>
  );
}

function FileGroup({ task, title, files, cap }: { task: CloudTransfer; title: string; files: CloudTransferFile[]; cap?: number }) {
  const [visible, setVisible] = useState(pageSize);
  if (!files.length) return null;
  return (
    <section>
      <h4>
        {title}
        <small>{files.length}</small>
        {cap !== undefined && (
          <em>
            占用 {files.length} / {cap} 个文件名额
          </em>
        )}
      </h4>
      {files.slice(0, visible).map((f) => {
        const Icon = icon(f.name);
        const progress = percent(f.progress);
        return (
          <div className="pc-part" key={f.name}>
            <div>
              <Icon size={14} />
              <span title={f.name}>{relativeName(task, f.name)}</span>
              {f.status === 'running' ? (
                <b>{rate(f.speed)}</b>
              ) : f.skipped ? (
                <small>已有同名文件</small>
              ) : f.status === 'completed' ? (
                <CheckCircle2 size={14} />
              ) : (
                <small>{compactBytes(f.total_bytes)}</small>
              )}
            </div>
            {f.status === 'running' && (
              <>
                <Progress task={f} />
                <div className="pc-capline">
                  <small>
                    {compactBytes(f.bytes)} / {compactBytes(f.total_bytes)}
                  </small>
                  <small>{progress === null ? '准备中' : progress + '%'}</small>
                </div>
              </>
            )}
            {f.error && <small className="pc-error">{f.error}</small>}
          </div>
        );
      })}
      {visible < files.length && (
        <ConsoleButton variant="ghost" size="sm" onClick={() => setVisible((n) => n + pageSize)}>
          显示更多（{visible} / {files.length}）
        </ConsoleButton>
      )}
    </section>
  );
}

export function TaskDetail({
  task,
  state,
  loading,
  failed,
  actions,
}: {
  task: CloudTransfer;
  state: PikParallel;
  loading: boolean;
  failed: boolean;
  actions: ReactNode;
}) {
  const { total, done } = counts(task);
  const name = transferName(task);
  const files = task.files;
  const running = files.length ? files.filter((f) => f.status === 'running') : pikRunning(task);
  const waiting = files.filter((f) => ['queued', 'submitting'].includes(f.status));
  const copied = files.filter((f) => f.status === 'completed' && !f.skipped);
  const skipped = [
    ...new Set([...(task.skipped_names ?? []), ...files.filter((f) => f.skipped).map((f) => f.name)]),
  ];
  const [visible, setVisible] = useState(pageSize);
  return (
    <div className="pc-detail">
      <div className="pc-det-top">
        <div>
          <FolderOpen size={19} />
          <h3 title={name}>{name}</h3>
          <b>{task.status === 'running' ? rate(task.speed) : statusLabel[task.status]}</b>
        </div>
        <p>
          PikPak{task.proxy ? ' · ' + task.proxy : ''} → {pikDestination(task)}
        </p>
        <ProgressLine task={task} />
        <div className="pc-capline">
          <span>
            {compactBytes(task.bytes)} / {compactBytes(task.total_bytes)}
          </span>
          <span>{total == null ? '清单待确认' : '已完成 ' + done + ' / ' + total + ' 个文件'}</span>
        </div>
        {task.error && <p className="pc-error">{task.error}</p>}
      </div>
      {loading && (
        <p role="status" className="pc-meta">
          正在取得单文件进度…
        </p>
      )}
      {failed && (
        <p role="alert" className="pc-meta pc-error">
          详情暂不可用，正在显示最近的传输状态。
        </p>
      )}
      <FileGroup task={task} title="下载中" files={running} cap={Math.max(state.effective_files, state.active_files)} />
      <FileGroup task={task} title="等待下载" files={waiting} />
      <FileGroup task={task} title="复制失败" files={files.filter((f) => f.status === 'failed')} />
      <FileGroup
        task={task}
        title="未复制"
        files={files.filter((f) => ['unknown', 'cancelled', 'cancel_requested'].includes(f.status))}
      />
      <FileGroup task={task} title="已完成" files={copied} />
      {skipped.length > 0 && (
        <details className="pc-meta">
          <summary>已跳过 {skipped.length} 个已有文件</summary>
          {skipped.slice(0, visible).map((path) => (
            <p key={path}>{path}</p>
          ))}
          {visible < skipped.length && (
            <ConsoleButton size="sm" variant="ghost" onClick={() => setVisible((n) => n + pageSize)}>
              显示更多
            </ConsoleButton>
          )}
        </details>
      )}
      <div className="pc-det-action">
        {targetLink(task)}
        {actions}
      </div>
    </div>
  );
}
