import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { onlineManager, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CloudOff, Layers3, Radar, RefreshCw, UploadCloud, X } from 'lucide-react';

import { getStructuredApiError } from '../../api/errors';
import { signalIcon, type TaskSignal } from '../../utils/taskSignal';

type Signal = Exclude<TaskSignal, 'idle'>;
export interface Notice {
  id?: string;
  title: string;
  detail: string;
  href: string;
  label: string;
  mode: Signal;
  meta: string;
  percent?: number | null;
}

/** Keep the static icon intact when logged out or idle, including deployments under a subpath. */
export function useTaskIcon(mode: TaskSignal, percent: number | null) {
  const original = useRef<string>();
  const uri = signalIcon(mode, percent);
  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    if (!link) return;
    original.current = link.href;
    return () => { if (original.current) link.href = original.current; };
  }, []);
  useEffect(() => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="icon"][type="image/svg+xml"]');
    const next = uri ?? original.current;
    if (link && next && link.href !== next) link.href = next;
  }, [uri]);
}

/** Subscribe only to the visible listing. A forbidden or expired path is not a connection failure. */
export function useConnection() {
  const client = useQueryClient();
  const cache = client.getQueryCache();
  const subscribe = useCallback((refresh: () => void) => cache.subscribe(event => {
    if (event.query.queryKey[0] === 'filesystem' && event.query.queryKey[1] === 'workspace') refresh();
  }), [cache]);
  const listingFailed = useSyncExternalStore(subscribe, () => cache.findAll({
    queryKey: ['filesystem', 'workspace'], type: 'active',
  }).some(query => {
    if (query.state.status !== 'error') return false;
    const status = getStructuredApiError(query.state.error).status;
    return status === 0 || (status != null && status >= 500);
  }), () => false);
  const [online, setOnline] = useState(() => onlineManager.isOnline());
  useEffect(() => onlineManager.subscribe(setOnline), []);
  return { online, listingFailed };
}

/** Use the actual file inspector, falling back to the in-flow mobile slot when it closes. */
function useNoticeSlot() {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const pane = document.getElementById('main-content');
    if (!pane) return;
    const locate = () => {
      const desk = pane.querySelector<HTMLElement>('.has-inspector .nfc-file-workspace-inspector:not([aria-hidden=true]) .paper-desk-place');
      const phone = pane.querySelector<HTMLElement>('.paper-mobile-place');
      setSlot(desk ?? phone);
    };
    locate();
    const observer = new MutationObserver(locate);
    observer.observe(pane, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-hidden'] });
    return () => observer.disconnect();
  }, []);
  return slot;
}

const icons = { scan: Radar, transfer: UploadCloud, success: CircleCheck, conflict: CircleAlert, offline: CloudOff };

export function TaskNotice({ notice, extra, autoFold, returnToFiles, dismiss, acknowledge, reconnect, reading }: {
  notice: Notice;
  extra: Notice[];
  autoFold: boolean;
  returnToFiles?: string;
  dismiss: () => void;
  acknowledge: (id: string) => void;
  reconnect: () => Promise<void>;
  reading: (value: boolean) => void;
}) {
  const slot = useNoticeSlot();
  const [checking, setChecking] = useState(false);
  const [retried, setRetried] = useState(false);
  const [folded, fold] = useState(false);
  const [expanded, expand] = useState(false);
  const finger = useRef<{ id: number; y: number; at: number; delta: number }>();
  const { mode, title, detail, href, label, meta, percent } = notice;
  const Icon = icons[mode];
  const live = mode === 'scan' || mode === 'transfer';
  const routeState = returnToFiles ? { fileWorkspaceReturn: returnToFiles } : undefined;
  const issues = extra.filter(item => item.mode === 'conflict').length;
  const completed = extra.filter(item => item.mode === 'success').length;
  const active = extra.length - issues - completed;
  const summary = [issues && `${issues} 项待核对`, active && `${active} 项进行中`, completed && `${completed} 项完成`].filter(Boolean).join(' · ');
  const caption = mode === 'offline' ? title : mode === 'conflict' ? '需要核对' : mode === 'success'
    ? '已完成' : `${mode === 'scan' ? '扫描' : '处理中'} ${percent == null ? '' : `${percent}%`}`;

  useEffect(() => { if (autoFold) fold(true); }, [autoFold]);
  useEffect(() => () => reading(false), [reading]);

  function start(event: PointerEvent<HTMLElement>) {
    if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button,a,.paper-report-rows')) return;
    finger.current = { id: event.pointerId, y: event.clientY, at: event.timeStamp, delta: 0 };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function drag(event: PointerEvent<HTMLElement>) {
    const from = finger.current;
    if (!from || from.id !== event.pointerId) return;
    from.delta = event.clientY - from.y;
    if (document.documentElement.dataset.motion === 'off' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const style = event.currentTarget.style;
    style.transition = 'none';
    style.transform = `translateY(${from.delta > 0 ? Math.sqrt(from.delta) * 4 : from.delta * .12}px)`;
    style.opacity = String(1 - Math.min(.55, Math.max(0, from.delta) / 300));
  }
  function release(event: PointerEvent<HTMLElement>) {
    const from = finger.current;
    if (!from || from.id !== event.pointerId) return;
    if (event.type === 'lostpointercapture' && event.target !== event.currentTarget &&
        event.currentTarget.hasPointerCapture(event.pointerId)) return;
    finger.current = undefined;
    const style = event.currentTarget.style;
    style.transition = style.opacity = style.transform = '';
    if (event.type === 'pointerup' && (from.delta > 46 || (from.delta > 15 && from.delta / (event.timeStamp - from.at) > .38))) {
      fold(true);
      expand(false);
      reading(false);
    }
  }
  function follow(row: Notice) {
    if (row.id) acknowledge(row.id);
    dismiss();
  }
  async function retry() {
    setChecking(true);
    try { await reconnect(); } finally { setChecking(false); setRetried(true); }
  }
  // Only the file browser reserves space for a persistent capsule.
  if (typeof document === 'undefined' || (!slot && autoFold)) return null;
  const tone = mode === 'conflict' || mode === 'offline' ? 'warn' : live ? 'live' : 'good';
  return createPortal(<section className={'paper-report-resident' + (slot ? '' : ' paper-report-overlay')}
    aria-label="任务动态" data-tone={tone} data-folded={folded} data-state={mode}
    onPointerEnter={() => reading(true)} onPointerLeave={() => reading(false)}
    onFocus={() => reading(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) reading(false); }}>
    {folded ? <button type="button" className="paper-report-capsule" aria-label="展开任务动态" onClick={() => { expand(false); fold(false); }}>
      <Icon size={16} /><strong>{caption}</strong>
      {summary && <><i /><span>{summary}</span></>}<ChevronDown size={15} />
    </button> : <div className="paper-report-bundle" onPointerDown={start} onPointerMove={drag} onPointerUp={release}
      onLostPointerCapture={release} onPointerCancel={release}>
      <div className="paper-report-handle" />
      <div className="paper-report-label"><span><Layers3 size={14} />任务动态 <b>{extra.length + 1}</b></span>
        <button type="button" aria-label="收起为状态胶囊" onClick={() => { fold(true); expand(false); reading(false); }}><ChevronDown size={17} /></button>
        <button type="button" aria-label="关闭任务提醒" onClick={dismiss}><X size={15} /></button>
      </div>
      <div className="paper-report-lead">
        <i><Icon size={19} /></i>
        <div><strong title={title}>{title}</strong>
          <div role="status" className="paper-report-sub" title={meta + ' · ' + detail}>
            {retried && !checking ? '仍未连接，稍后重试' : live ? `${detail} · ${meta}` : detail}
          </div>
        </div>
        {mode === 'offline' ? <button type="button" className="paper-report-action" disabled={checking} onClick={() => void retry()}>
          {checking ? '正在检查' : label}<RefreshCw size={14} /></button>
          : <Link className="paper-report-action" to={href} state={routeState} onClick={() => follow(notice)}>
            {label}<ArrowUpRight size={14} /></Link>}
      </div>
      {live && <progress className="paper-progress" aria-label="任务进度" max={100} value={percent ?? undefined} />}
      {extra.length > 0 && <>
        <div className="paper-report-rows" data-expanded={expanded} aria-hidden={!expanded}>
          <div>{extra.map(item => {
            const RowIcon = icons[item.mode];
            return <Link to={item.href} state={routeState} key={item.id} tabIndex={expanded ? 0 : -1}
              title={`${item.meta} · ${item.detail}`} data-mode={item.mode} onClick={() => follow(item)}>
              <RowIcon size={16} /><strong>{item.title}</strong><span>{item.detail}</span><ChevronRight size={14} />
            </Link>;
          })}</div>
        </div>
        <button type="button" className="paper-report-more" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          <span key={summary}><i>{issues ? <CircleAlert size={12} /> : active ? <Radar size={12} /> : <Check size={12} />}</i>另有 {summary}</span>
          <strong>{expanded ? '收起' : '展开'}<ChevronDown size={14} /></strong>
        </button>
      </>}
    </div>}
  </section>, slot ?? document.body);
}
