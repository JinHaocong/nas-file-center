import { useCallback, useEffect, useRef, useState } from 'react';

import { getStructuredApiError } from '../../api/errors';
import { activationUrl, pikpakApi, type PikSession } from '../../api/pikpak';
import { useConsoleToast } from '../../components/ui/ConsoleToast';

type Panel = '' | 'instructions' | 'manage' | 'disconnect';
type Action = 'status' | 'begin' | 'poll' | 'cancel' | 'disconnect';

const initial: PikSession = { status: 'start', proxy: '' };

/** Keep user codes in memory. The server owns the device secret, expiration and polling interval. */
export function usePik(enabled: boolean) {
  const [session, setSession] = useState<PikSession>(initial);
  const [ready, setReady] = useState(false);
  const [step, open] = useState<Panel>('');
  const [fresh, show] = useState(false);
  const [help, toggle] = useState(false);
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState<Action>();
  const [seconds, remaining] = useState(0);
  const [failure, warn] = useState('');
  const toast = useConsoleToast();
  const copyTimeout = useRef<number>();
  const guideFocus = useRef<HTMLHeadingElement>(null);
  const sessionRef = useRef(session);
  const inFlight = useRef<Action>();
  const queued = useRef<'cancel' | 'begin'>();
  const generation = useRef(0);
  const flow = session.status === 'guide' ? session : undefined;

  const update = useCallback((next: PikSession) => {
    const previous = sessionRef.current;
    if (next.status === 'guide') {
      if (
        !activationUrl(next.verification_uri) ||
        !next.user_code ||
        !Number.isFinite(Date.parse(next.expires_at))
      ) {
        next = { status: 'network', proxy: next.proxy };
      } else {
        remaining(Math.max(0, Math.ceil((Date.parse(next.expires_at) - Date.now()) / 1000)));
      }
    }
    if (previous.status !== next.status) {
      show(previous.status === 'guide' && next.status === 'linked');
      setCopied(false);
      toggle(false);
      open('');
      if (next.status !== 'linked')
        requestAnimationFrame(() => guideFocus.current?.focus({ preventScroll: true }));
    }
    sessionRef.current = next;
    setSession(next);
    setReady(true);
  }, []);

  const send = useCallback(
    async (action: Action) => {
      if (!enabled) return;
      if (inFlight.current) {
        if (inFlight.current === 'poll' && (action === 'cancel' || action === 'begin')) {
          queued.current = action;
          setPending(action);
        }
        return;
      }
      const current = sessionRef.current;
      const version = generation.current;
      inFlight.current = action;
      setPending(action);
      try {
        let next: PikSession;
        if (action === 'disconnect' && current.status === 'linked')
          next = await pikpakApi.disconnect(current.connection_id);
        else if (action === 'cancel' && current.status === 'guide') next = await pikpakApi.cancel(current.flow_id);
        else if (action === 'poll' && current.status === 'guide') next = await pikpakApi.poll(current.flow_id);
        else if (action === 'begin' && current.status === 'network') {
          // A failed poll may have left a valid challenge on the NAS.
          const previous = await pikpakApi.status();
          next = previous.status === 'guide' || previous.status === 'linked' ? previous : await pikpakApi.begin();
        } else if (action === 'begin') next = await pikpakApi.begin();
        else next = await pikpakApi.status();
        if (version !== generation.current) return;
        warn('');
        if (action !== 'poll') {
          toggle(false);
          setCopied(false);
          open('');
        }
        if (!queued.current || next.status === 'linked') update(next);
      } catch (error) {
        if (version !== generation.current || queued.current) return;
        const info = getStructuredApiError(error);
        if (info.code === 'PIKPAK_BUSY' && action === 'poll') return;
        if (action === 'disconnect' || action === 'cancel' || info.code === 'PIKPAK_BUSY') {
          toast.error(info.message);
          if (info.code !== 'PIKPAK_REVOKED') return;
        }
        warn(info.message);
        update({ status: info.code === 'PIKPAK_REVOKED' ? 'revoked' : 'network', proxy: current.proxy });
      } finally {
        if (version === generation.current) {
          inFlight.current = undefined;
          const deferred = queued.current;
          queued.current = undefined;
          setPending(undefined);
          if (deferred && sessionRef.current.status === 'guide') void send(deferred);
        }
      }
    },
    [enabled, toast, update]
  );

  const refresh = useCallback(() => {
    void send('status');
  }, [send]);

  useEffect(() => {
    if (enabled) refresh();
    return () => {
      ++generation.current;
      inFlight.current = undefined;
      queued.current = undefined;
      window.clearTimeout(copyTimeout.current);
    };
  }, [enabled, refresh]);

  useEffect(() => {
    if (!enabled || !flow) return;
    const deadline = Date.parse(flow.expires_at);
    const timer = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      remaining(left);
      if (!left && !inFlight.current) update({ status: 'expired', proxy: flow.proxy });
    }, 500);
    const poll = !pending ? window.setTimeout(() => void send('poll'), Math.max(2, flow.interval) * 1000) : null;
    return () => {
      window.clearInterval(timer);
      if (poll !== null) window.clearTimeout(poll);
    };
  }, [flow, pending, enabled, send, update]);

  useEffect(() => {
    if (!enabled) return;
    function resume() {
      if (document.visibilityState !== 'visible') return;
      const state = sessionRef.current.status;
      if (state === 'guide') void send('poll');
      if (state === 'linked') refresh();
    }
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [enabled, refresh, send]);

  function takeCode() {
    if (!flow || !seconds) return;
    const fail = () => toast.error('复制失败，请手动复制完整短码。');
    if (!navigator.clipboard?.writeText) return fail();
    navigator.clipboard.writeText(flow.user_code).then(() => {
      setCopied(true);
      window.clearTimeout(copyTimeout.current);
      copyTimeout.current = window.setTimeout(() => setCopied(false), 2200);
    }, fail);
  }

  const url = flow ? activationUrl(flow.verification_uri) : '';
  function activate() {
    if (!url || !seconds) return;
    takeCode();
    // Keep this in the original user gesture so mobile browsers can open the tab.
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  return {
    phase: session.status,
    ready,
    step,
    open,
    fresh,
    show,
    copied,
    help,
    toggle,
    seconds,
    proxy: session.proxy,
    guideFocus,
    code: flow?.user_code ?? '',
    url,
    failure,
    takeCode,
    activate,
    linked: session.status === 'linked',
    linkKey: session.status === 'linked' ? session.connection_id : '',
    busy: Boolean(pending && pending !== 'poll'),
    refresh,
    begin: () => void send('begin'),
    disconnect: () => void send('disconnect'),
    cancel: () => (flow ? void send('cancel') : update(initial)),
  };
}

export type PikState = ReturnType<typeof usePik>;
