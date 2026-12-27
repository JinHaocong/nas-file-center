import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, ChevronUp, CircleAlert, Copy, LoaderCircle, TriangleAlert } from 'lucide-react';

import type { TaskEvent, TaskId } from '../../types/task';
import { formatDateTime } from '../../utils/format';
import { sanitizeContext } from '../../utils/sanitize';
import { copyExactText, copyUsingSelection, readClipboardWriter } from '../../utils/clipboard';
import { TASK_LOG_LEVEL_MAP } from './task_utils';

interface Props {
  items: TaskEvent[];
  taskId: TaskId;
  following: boolean;
  onPause: () => void;
  earlier?: (beforeInsert: () => void) => Promise<void>;
  loadingOlder: boolean;
  olderError: boolean;
  warningJump: number;
  expanded: readonly TaskEvent['id'][];
  onToggle: (id: TaskEvent['id']) => void;
}

const labels: Record<string, string> = {
  source: '源文件',
  target: '目标文件',
  directory: '目录',
  path: '路径',
  reason: '原因',
  source_path: '源路径',
  target_path: '目标路径',
  root: '根目录',
  count: '数量',
  session: '会话标识',
};
/** Catch credentials embedded in messages and URLs in addition to structured sensitive keys. */
function redactText(value: string) {
  return value
    .replace(/(https?:\/\/)[^/\s@]+@/giu, '$1***REDACTED***@')
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, '$1 ***REDACTED***')
    .replace(
      /((?:password|passwd|secret|token|api[_-]?key|cookie|session)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^&\s;,"']+)/gi,
      '$1***REDACTED***',
    );
}
function formatValue(value: unknown) {
  if (value === '***REDACTED***') return '已脱敏';
  return typeof value === 'string'
    ? redactText(value)
    : JSON.stringify(
        value,
        (key, child) => {
          if (/api[-_]?key/i.test(key)) return '***REDACTED***';
          return typeof child === 'string' ? redactText(child) : child;
        },
        2,
      );
}

function LogCopy({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle' || state === 'busy') return;
    const timer = window.setTimeout(() => setState('idle'), 2400);
    return () => window.clearTimeout(timer);
  }, [state]);
  async function copy(button: HTMLButtonElement) {
    if (state === 'busy') return;
    setState('busy');
    const result = await copyExactText(text, {
      writer: readClipboardWriter(() => navigator.clipboard),
      fallback: (value) => copyUsingSelection(value, button.closest<HTMLElement>('[role=dialog]') ?? document.body),
    });
    setState(result === 'copied' ? 'copied' : 'failed');
  }
  return (
    <button
      className="nfc-paper-log-copy"
      type="button"
      data-state={state}
      onClick={(event) => void copy(event.currentTarget)}
    >
      {state === 'copied' ? <Check size={14} /> : <Copy size={14} />}
      <span aria-live="polite">
        {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败，请手动选择' : '复制脱敏详情'}
      </span>
    </button>
  );
}

/** Build the on-screen fields and copied text from exactly the same redacted object. */
function EventLine({
  record,
  expanded,
  onToggle,
  taskId,
}: {
  record: TaskEvent;
  expanded: boolean;
  taskId: TaskId;
  onToggle: Props['onToggle'];
}) {
  const id = useId();
  const hasFields = Boolean(record.context && Object.keys(record.context).length);
  const fields = Object.entries(expanded ? sanitizeContext(record.context) ?? {} : {}).map(([key, value]) => ({
    key,
    label: Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : key,
    value: /api[-_]?key/i.test(key) ? '已脱敏' : formatValue(value),
  }));
  const message = redactText(record.message ?? '');
  const time = formatDateTime(record.timestamp);
  const level = TASK_LOG_LEVEL_MAP[record.level]?.label ?? record.level;
  const copy = (
    <span>
      <strong>{message || record.event_type || '—'}</strong>
      <small>
        {level}
        {message && record.event_type ? ` · ${record.event_type}` : ''}
      </small>
    </span>
  );
  return (
    <li
      data-level={record.level}
      data-event={record.id}
      tabIndex={record.level === 'warning' && !hasFields ? -1 : undefined}
    >
      <time dateTime={record.timestamp ?? undefined} title={time} aria-label={time}>
        {time.slice(11) || time}
      </time>
      <i aria-hidden="true">
        {record.level === 'warning' ? (
          <TriangleAlert size={14} />
        ) : record.level === 'error' ? (
          <CircleAlert size={15} />
        ) : null}
      </i>
      <div className="nfc-paper-log-entry">
        {hasFields ? (
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={expanded ? id : undefined}
            onClick={() => onToggle(record.id)}
          >
            {copy}
            <ChevronDown size={16} />
          </button>
        ) : (
          copy
        )}
        {expanded && fields.length > 0 && (
          <div id={id} className="nfc-paper-log-context">
            <dl>
              {fields.map(({ key, label, value }) => (
                <div key={key}>
                  <dt title={key}>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
            <LogCopy
              text={[
                `任务 #${taskId} · ${time}`,
                `${level} · ${record.event_type}`,
                message,
                ...fields.map((field) => `${field.label}  ${field.value}`),
              ].join('\n')}
            />
          </div>
        )}
      </div>
    </li>
  );
}

/** Keep the first visible record at its original viewport offset while prepending older pages. */
export function TaskLogTimeline({
  items,
  following,
  onPause,
  warningJump,
  expanded,
  onToggle,
  taskId,
  earlier,
  loadingOlder,
  olderError,
}: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const lastJump = useRef(warningJump);
  const last = items[items.length - 1]?.id;
  const first = items[0]?.id;
  const anchor = useRef<{ row: HTMLElement; top: number; trailing: number }>();
  const startTouch = useRef<number>();
  const [pulled, setPulled] = useState(false);
  function load() {
    if (!earlier || loadingOlder) return;
    void earlier(() => {
      const el = scroll.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      const row = Array.from(el.querySelectorAll<HTMLElement>('li[data-event]')).find(
        (node) => node.getBoundingClientRect().bottom > top,
      );
      // A short last page can leave empty space below its last event. Preserve that space too.
      const end = el.querySelector<HTMLElement>('li[data-event]:last-child');
      const trailing = end ? Math.max(10, el.getBoundingClientRect().bottom - end.getBoundingClientRect().bottom) : 10;
      if (row) anchor.current = { row, top: row.getBoundingClientRect().top, trailing };
    });
  }
  useLayoutEffect(() => {
    const before = anchor.current;
    if (scroll.current && before?.row.isConnected) {
      scroll.current.style.paddingBottom = `${before.trailing}px`;
      scroll.current.scrollTop += before.row.getBoundingClientRect().top - before.top;
    }
    anchor.current = undefined;
  }, [first]);
  useLayoutEffect(() => {
    if (lastJump.current === warningJump) return;
    lastJump.current = warningJump;
    const warning = scroll.current?.querySelector<HTMLElement>('li[data-level=warning]');
    if (!warning) return;
    (warning.querySelector('button') ?? warning).focus({ preventScroll: true });
    warning.scrollIntoView({ block: 'center' });
  }, [warningJump]);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element || !following) return;
    element.style.removeProperty('padding-bottom');
    const sync = () => {
      element.scrollTop = element.scrollHeight;
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, [last, following]);
  return (
    <div
      className="nfc-paper-log-timeline"
      tabIndex={0}
      role="region"
      aria-label="任务事件"
      ref={scroll}
      onTouchStart={(e) => {
        startTouch.current =
          e.currentTarget.scrollTop <= 2 && e.touches.length === 1 ? e.touches[0].clientY : undefined;
      }}
      onTouchMove={(e) => {
        if (earlier && startTouch.current !== undefined)
          setPulled(e.touches.length === 1 && e.touches[0].clientY - startTouch.current > 42);
      }}
      onTouchEnd={() => {
        if (pulled) load();
        startTouch.current = undefined;
        setPulled(false);
      }}
      onTouchCancel={() => {
        startTouch.current = undefined;
        setPulled(false);
      }}
      onScroll={(event) => {
        const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
        if (following && scrollHeight - clientHeight - scrollTop > 12) onPause();
      }}
    >
      <div className="nfc-paper-log-start">
        {earlier ? (
          <button
            type="button"
            className="nfc-paper-log-earlier"
            onClick={load}
            data-pulled={pulled}
            aria-busy={loadingOlder}
          >
            {loadingOlder ? <LoaderCircle size={14} /> : <ChevronUp size={15} />}
            {loadingOlder ? '正在加载…' : olderError ? '加载失败，重试' : pulled ? '松开加载更早记录' : '加载更早记录'}
          </button>
        ) : (
          <span>{first ? formatDateTime(items[0].timestamp).slice(0, 10) : ''} · 已到最早记录</span>
        )}
      </div>
      <ol>
        {items.map((record) => (
          <EventLine
            key={record.id}
            record={record}
            taskId={taskId}
            expanded={expanded.includes(record.id)}
            onToggle={onToggle}
          />
        ))}
      </ol>
    </div>
  );
}
