import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';
import { ConsoleSheet } from '../ui/ConsoleSheet';
import { SettingsGroup, SettingsRow, SettingsStatus } from './SettingsRows';
import { getStructuredApiError } from '../../api/errors';
import { zspaceAuthorizationApi, type ZSpaceAuthorizationAttempt, type ZSpaceConnectionStatus } from '../../api/zspaceAuthorization';

const queryKey = ['settings', 'zspace-authorization'] as const;
const statusLabels: Record<ZSpaceConnectionStatus, string> = {
  authorized: '已授权',
  needs_login: '待授权',
  unconfigured: '待配置',
  unavailable: '连接不可用',
  connected: '连接正常',
  authorization_failed: '授权验证失败',
  unreachable: '暂时无法连接',
};

interface PendingAuthorization extends ZSpaceAuthorizationAttempt {
  deadline: number;
}

/** Open only the HTTPS authorization page of the official ZSpace service. */
function isAuthorizationUrl(value: string) {
  try {
    const url = new URL(value);
    return url.origin === 'https://oauth.zconnect.cn' && url.pathname === '/wbui/authorize' &&
      !url.username && !url.password && !url.hash && url.searchParams.has('state');
  } catch {
    return false;
  }
}

/** Keep one browser authorization request active and discard its code after submission. */
export function ZSpaceAuthorization() {
  const client = useQueryClient();
  const statusQuery = useQuery({ queryKey, queryFn: zspaceAuthorizationApi.status, retry: false });
  const [connection, setConnection] = useState<ZSpaceConnectionStatus>();
  const [attempt, setAttempt] = useState<PendingAuthorization | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [busy, setBusy] = useState<'check' | 'start' | 'complete' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const current = useRef<PendingAuthorization | null>(null);
  const mounted = useRef(false);
  const action = useRef(false);
  const codeField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (current.current) void zspaceAuthorizationApi.cancel(current.current.id).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!attempt) return;
    const deadline = attempt.deadline;
    /** Recalculate from the deadline so switching browser tabs cannot extend the window. */
    function updateRemaining() {
      setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    }
    updateRemaining();
    const timer = setInterval(updateRemaining, 1000);
    return () => clearInterval(timer);
  }, [attempt]);

  /** Clear the local challenge and ask the backend to stop its pending CLI process. */
  function clearAttempt() {
    const id = current.current?.id;
    current.current = null;
    setAttempt(null);
    setError('');
    return id ? zspaceAuthorizationApi.cancel(id).catch(() => {}) : Promise.resolve();
  }

  /** Check the live connection only in response to the refresh button. */
  async function checkConnection() {
    if (action.current || current.current) return;
    action.current = true;
    setBusy('check');
    setNotice('');
    setError('');
    try {
      const result = await zspaceAuthorizationApi.check();
      if (mounted.current) setConnection(result.status);
    } catch {
      if (mounted.current) setConnection('unavailable');
    } finally {
      action.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  /** Request a new link only after releasing any locally held attempt. */
  async function start() {
    if (action.current) return;
    action.current = true;
    setBusy('start');
    setNotice('');
    await clearAttempt();
    try {
      const result = await zspaceAuthorizationApi.start();
      if (!mounted.current || !isAuthorizationUrl(result.url) ||
          !Number.isInteger(result.expires_in) || result.expires_in <= 0 || result.expires_in > 180) {
        void zspaceAuthorizationApi.cancel(result.id).catch(() => {});
        if (mounted.current) setError('未能取得有效的极空间授权链接，请重试。');
        return;
      }
      const pending = { ...result, deadline: Date.now() + result.expires_in * 1000 };
      current.current = pending;
      setSeconds(result.expires_in);
      setAttempt(pending);
    } catch (failure) {
      if (mounted.current) setError(getStructuredApiError(failure).message || '无法发起极空间授权。');
    } finally {
      action.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  /** Read the one-time code from the form only when submitting it. */
  async function complete(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const pending = current.current;
    const field = codeField.current;
    if (action.current || !pending || !field || Date.now() >= pending.deadline) return;
    const code = field.value.trim();
    if (!code) {
      field.focus();
      return;
    }
    field.value = '';
    action.current = true;
    setBusy('complete');
    setError('');
    try {
      const result = await zspaceAuthorizationApi.complete(pending.id, code);
      if (!mounted.current) return;
      current.current = null;
      setAttempt(null);
      setConnection(undefined);
      client.setQueryData(queryKey, { status: result.status });
      setNotice('极空间授权完成。');
    } catch (failure) {
      if (mounted.current) setError(getStructuredApiError(failure).message || '授权未完成，请重新获取链接。');
    } finally {
      action.current = false;
      if (mounted.current) setBusy(null);
    }
  }

  const status = connection ?? statusQuery.data?.status;
  const authorization = status === 'unavailable' ? statusQuery.data?.status : status;
  const available = authorization && authorization !== 'unconfigured' && authorization !== 'unavailable';
  const tone = status === 'authorized' || status === 'connected' ? 'success'
    : status === 'authorization_failed' || status === 'unreachable' ? 'warning' : 'neutral';
  return (
    <SettingsGroup title="极空间授权">
      <SettingsRow label="当前连接" description="供 Worker 将已确认的附带文件送入极空间系统回收站。">
        <span role="status"><SettingsStatus tone={busy === 'check' ? 'neutral' : tone}>
          {busy === 'check' ? '正在检查连接' : status ? statusLabels[status] : statusQuery.isPending ? '正在读取' : '状态读取失败'}
        </SettingsStatus></span>
        <ConsoleButton size="sm" loading={busy === 'check'} disabled={busy !== null || statusQuery.isPending}
          leadingIcon={<ConsoleIcon name="refresh" size={15} />}
          onClick={checkConnection}>刷新状态</ConsoleButton>
        {available && <ConsoleButton size="sm" loading={busy === 'start'} disabled={busy !== null}
          leadingIcon={<ConsoleIcon name="lock" size={15} />} onClick={() => { void start(); }}>
          {authorization === 'needs_login' ? '连接极空间' : '重新授权'}
        </ConsoleButton>}
      </SettingsRow>
      {status === 'unconfigured' && <p className="nfc-settings-group-note">请在部署配置中为 API 和 Worker 配置极空间 CLI、共用授权卷和目录映射。</p>}
      {notice && <p className="nfc-settings-group-note" role="status">{notice}</p>}
      {!attempt && error && <p className="nfc-v2-settings-error" role="alert">{error}</p>}
      {attempt && <ConsoleSheet open title="极空间账号授权"
        description="在极空间网页选中设备并确认授权，再把网页显示的一次性授权码填到这里。"
        dismissDisabled={busy === 'complete'} onClose={() => { void clearAttempt(); }}>
        <form className="nfc-zspace-authorization-form" onSubmit={event => { void complete(event); }}>
          {seconds > 0 ? <>
            <a href={attempt.url} target="_blank" rel="noopener noreferrer"
              className="nfc-console-button nfc-console-button-secondary nfc-console-button-md">
              <ConsoleIcon name="arrow-right" size={16} />
              <span className="nfc-console-button-label">打开极空间授权页</span>
            </a>
            <label>
              <span>一次性授权码</span>
              <input ref={codeField} type="password" autoComplete="off" spellCheck={false}
                maxLength={64} required disabled={busy !== null} />
            </label>
            <p className="nfc-settings-help">链接剩余 {Math.floor(seconds / 60)} 分 {seconds % 60} 秒</p>
          </> : <p role="status">授权链接已过期，请重新获取。</p>}
          {error && <p className="nfc-v2-settings-error" role="alert">{error}</p>}
          <div className="nfc-action-bar">
            {seconds > 0 && <ConsoleButton type="submit" variant="primary" loading={busy === 'complete'}>
              完成授权
            </ConsoleButton>}
            <ConsoleButton variant="secondary" disabled={busy !== null} onClick={() => { void start(); }}>
              重新获取授权链接
            </ConsoleButton>
          </div>
        </form>
      </ConsoleSheet>}
    </SettingsGroup>
  );
}
