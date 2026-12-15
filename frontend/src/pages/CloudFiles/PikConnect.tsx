import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowRight,
  ChevronDown,
  CircleHelp,
  Cloud,
  Copy,
  ExternalLink,
  Check,
  KeyRound,
  RefreshCw,
  ScanLine,
  ShieldCheck,
  Timer,
  Unplug,
  X,
  WifiOff,
  Clock3,
  ShieldAlert,
  LoaderCircle,
  type LucideIcon,
} from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';

import { ConsoleButton as Btn } from '../../components/ui/ConsoleButton';
import type { PikState } from './usePik';
export { usePik, type PikState } from './usePik';

type Props = { p: PikState };
const labels = {
  start: '未连接',
  guide: '等待授权',
  expired: '短码已过期',
  denied: '未获授权',
  network: '连接中断',
  revoked: '需要重新授权',
  linked: '已连接',
};
function Art() {
  return (
    <svg className="pp-art" viewBox="0 0 280 114" fill="none" aria-hidden="true">
      <defs>
        <pattern id="p-dot" width="9" height="9" patternUnits="userSpaceOnUse">
          <circle cx="2.5" cy="2.5" r=".85" fill="currentColor" opacity=".22" />
        </pattern>
        <linearGradient id="pp-mint" x2=".2" y2="1">
          <stop stopColor="#fff" />
          <stop offset="1" stopColor="#c9e4d9" />
        </linearGradient>
      </defs>
      <rect width="266" height="107" rx="53" fill="url(#p-dot)" x="7" y="3" />
      <g stroke="#397660" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M96 58h86" strokeDasharray="3 5" />
        <circle cx="140" cy="58" r="13.5" fill="#25604c" />
        <path d="M134 58h12m-5-5 5 5-5 5" stroke="#fff" />
        <path
          d="M49 81a18 18 0 0 1-2-36 27 27 0 0 1 52-1 19 19 0 0 1-1 37Z"
          fill="#c9e3d8"
          stroke="none"
          transform="translate(0,4)"
        />
        <path d="M46 76a17 17 0 0 1 0-34 26 26 0 0 1 51-1 18 18 0 0 1-1 35Z" fill="url(#pp-mint)" />
        <g transform="rotate(-7 74 65)">
          <path d="M56 54q0-3 3-3h11l5 5h15q3 0 3 3v20q0 3-3 3H59q-3 0-3-3Z" fill="#f6d990" stroke="#967132" />
          <path d="M56 61h37v18q0 3-3 3H59q-3 0-3-3Z" fill="#fceabd" stroke="#967132" />
        </g>
        <rect
          x="182"
          y="26"
          width="58"
          height="64"
          rx="10"
          fill="#abcaba"
          stroke="none"
          transform="translate(3 4)"
        />
        <rect x="182" y="26" width="58" height="64" rx="10" fill="url(#pp-mint)" />
        <path d="M194 39h34v29h-34Z" fill="#f8fffa" />
        <path d="M211 39v29M203 49v8m16-8v8M194 78h14" />
        <circle cx="227" cy="78" r="2" fill="#397660" />
        <path d="M125 25v9m-4.5-4.5h9M254 54v8m-4-4h8M34 86v6m-3-3h6" opacity=".7" />
      </g>
    </svg>
  );
}
export function Account({ p }: Props) {
  return p.linked ? (
    <Btn
      variant="ghost"
      size="sm"
      className="pp-account"
      onClick={() => p.open('manage')}
      aria-label="管理 PikPak 连接"
    >
      <i />
      已连接<span>{p.proxy}</span>
      <ChevronDown size={13} />
    </Btn>
  ) : (
    <span className="pp-passive">
      <i />
      {labels[p.phase]}
    </span>
  );
}
function Help({ p }: Props) {
  return (
    <div className="pp-faq">
      <button type="button" aria-expanded={p.help} onClick={() => p.toggle(!p.help)}>
        <CircleHelp size={15} />
        授权页一直显示 Please wait？
        <ChevronDown size={14} />
      </button>
      {p.help && (
        <div>
          请用系统浏览器打开 <strong>mypikpak.com</strong>，切换网络后重试。短码过期时，请在这里重新获取。
          <button type="button" disabled={p.busy} onClick={p.begin}>
            重新获取短码
          </button>
        </div>
      )}
    </div>
  );
}
export function Connect({ p }: Props) {
  const titleRef = p.guideFocus;
  if (!p.ready)
    return (
      <div className="pp-center">
        <span role="status" className="pp-welcome">
          正在读取授权状态…
        </span>
      </div>
    );
  const errors: Partial<Record<PikState['phase'], [LucideIcon, string, string, string]>> = {
    expired: [Clock3, '授权短码已过期', '旧短码已失效。获取新短码后，请在 5 分钟内完成授权。', '重新获取短码'],
    denied: [
      ShieldAlert,
      '本次授权未通过',
      'PikPak 没有授予文件读取权限。你可以重新授权，或切换到其他来源。',
      '重新授权',
    ],
    network: [
      WifiOff,
      '暂时无法连接 PikPak',
      p.failure ||
        (p.proxy === 'WARP'
          ? 'NAS 通过 WARP 访问授权服务超时。请检查代理连接后重试。'
          : 'NAS 暂时无法访问授权服务，请检查网络后重试。'),
      '重试连接',
    ],
    revoked: [
      KeyRound,
      '请重新连接 PikPak',
      '当前授权已失效。重新授权后可继续浏览，已复制到 NAS 的文件不会受影响。',
      '重新授权',
    ],
  };
  const failure = errors[p.phase];
  if (failure) {
    const [Icon, title, detail, action] = failure;
    return (
      <div className="pp-center">
        <div className="pp-welcome">
          <span className="pp-alert">
            <Icon size={28} />
          </span>
          <h2 tabIndex={-1} ref={titleRef}>
            {title}
          </h2>
          <p>{detail}</p>
          <div className="pp-inline">
            <Btn disabled={p.busy} onClick={p.cancel}>
              返回
            </Btn>
            <Btn variant="primary" leadingIcon={<RefreshCw size={15} />} disabled={p.busy} onClick={p.begin}>
              {action}
            </Btn>
          </div>
        </div>
      </div>
    );
  }
  if (p.phase === 'start')
    return (
      <div className="pp-center">
        <div className="pp-welcome">
          <Art />
          <h2 tabIndex={-1} ref={titleRef}>
            连接 PikPak
          </h2>
          <p>浏览网盘中的文件和文件夹，直接复制到 NAS。</p>
          <Btn variant="primary" loading={p.busy} onClick={p.begin} className="pp-main">
            <span>开始授权</span>
            <ArrowRight size={16} />
          </Btn>
          <div className="pp-lock">
            <ShieldCheck size={15} />
            仅申请读取权限，不会修改云端文件
          </div>
        </div>
      </div>
    );
  const mins = String(Math.floor(p.seconds / 60)).padStart(2, '0'),
    secs = String(p.seconds % 60).padStart(2, '0');
  return (
    <div className="pp-center" key="guide">
      <section className="pp-guide">
        <div className="pp-heading">
          <div>
            <h2 ref={titleRef} tabIndex={-1}>
              授权 PikPak
            </h2>
            <p>在 PikPak 官网确认后，本页会自动显示云端文件。</p>
          </div>
          <div className="pp-clock" data-warn={p.seconds < 60}>
            <Timer size={15} />
            {mins}:{secs}
          </div>
        </div>
        <div className="pp-instructions">
          <div className="pp-qr">
            <div>
              <QRCodeSVG
                value={p.url}
                size={156}
                marginSize={2}
                level="M"
                fgColor="#132d24"
                aria-label="PikPak 官方授权二维码"
              />
            </div>
            <span>
              <ScanLine size={15} />
              手机扫码打开
            </span>
            <small>mypikpak.com</small>
          </div>
          <ol>
            <li>
              <div>
                <h3>
                  <span className="pp-wide">记下或复制短码</span>
                  <span className="pp-narrow">复制下方短码</span>
                </h3>
                <p className="pp-wide">短码仅供本人使用，请勿转发。</p>
                <p className="pp-narrow">短码仅供本人使用，请勿转发。</p>
                <div className="pp-code">
                  <code>{p.code.match(/.{1,6}/g)?.map((part, i) => <span key={i}>{part}</span>)}</code>
                  <Btn
                    size="sm"
                    aria-label="复制授权短码"
                    variant="ghost"
                    onClick={p.takeCode}
                    leadingIcon={p.copied ? <Check size={15} /> : <Copy size={15} />}
                  >
                    {p.copied ? '已复制' : '复制'}
                  </Btn>
                </div>
              </div>
            </li>
            <li>
              <div>
                <h3>
                  <span className="pp-wide">扫码或打开官网</span>
                  <span className="pp-narrow">打开 PikPak 官网</span>
                </h3>
                <p>
                  登录 <b>mypikpak.com</b>，输入完整短码。
                </p>
              </div>
            </li>
            <li>
              <div>
                <h3>确认只读授权</h3>
                <p>
                  核对设备 <b>NAS File Center</b>，仅允许读取文件。
                </p>
              </div>
            </li>
          </ol>
        </div>
        <div className="pp-buttons">
          <span role="status">
            <LoaderCircle size={15} />
            {p.busy ? '正在更新授权' : '等待你在官网确认'}
          </span>
          <Btn variant="ghost" disabled={p.busy} onClick={p.cancel}>
            取消
          </Btn>
          <Btn
            variant="primary"
            disabled={p.busy || !p.seconds}
            onClick={p.activate}
            leadingIcon={<ExternalLink size={15} />}
          >
            复制短码并打开授权页
          </Btn>
        </div>
        <Help p={p} />
      </section>
    </div>
  );
}
export function Popup({ p, localRoot, busy }: Props & { localRoot: string | null; busy: boolean }) {
  const instruct = p.step === 'instructions',
    manage = p.step === 'manage';
  const info = instruct
    ? ['PikPak 授权指引', '通过官网完成授权，无需在这里填写网盘密码。']
    : manage
      ? ['PikPak 连接', '通过 PikPak 官方 CLI 访问文件。']
      : ['断开 PikPak 连接？', '本机将清除授权。下次访问时需要重新连接。'];
  return (
    <Dialog.Root open={!!p.step} onOpenChange={(v) => !v && !p.busy && p.open('')}>
      <Dialog.Portal>
        <Dialog.Overlay className="nfc-v2-dialog-overlay nfc-cloud-copy-overlay" />
        <Dialog.Content
          onOpenAutoFocus={(ev) => {
            const h = document.querySelector<HTMLElement>('.pp-modal .nfc-cloud-copy-title h2');
            if (h) {
              ev.preventDefault();
              h.tabIndex = -1;
              h.focus({ preventScroll: true });
            }
          }}
          className="nfc-v2-dialog nfc-cloud-copy-dialog pp-modal"
          data-copy-step="review"
        >
          <header className="nfc-cloud-copy-header">
            <div className="nfc-cloud-copy-title">
              <span>
                {instruct ? <CircleHelp size={18} /> : manage ? <Cloud size={18} /> : <Unplug size={18} />}
              </span>
              <div>
                <Dialog.Title>{info[0]}</Dialog.Title>
                <Dialog.Description>{info[1]}</Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button className="nfc-v2-dialog-close" aria-label="关闭">
                <X size={18} />
              </button>
            </Dialog.Close>
          </header>
          <div className="pp-modal-inner">
            {instruct ? (
              <div className="pp-manual">
                <h3>1　获取授权短码</h3>
                <p>在「云端文件」选择 PikPak，点「开始授权」。短码有效期为 5 分钟，过期后可重新获取。</p>
                <h3>2　在 PikPak 官网输入短码</h3>
                <p>
                  用手机扫描二维码，或点「复制短码并打开授权页」。核对网址为 mypikpak.com，登录后输入完整短码。
                </p>
                <h3>3　允许读取文件</h3>
                <p>确认设备为 NAS File Center，仅允许读取文件。返回本页后会自动显示目录。</p>
                <div>无需提供密码或个人访问令牌。请勿将短码转发给他人。</div>
              </div>
            ) : p.step === 'disconnect' ? (
              <p>
                已复制到 NAS 的文件和云端原件都会保留。需要撤销服务端授权时，请前往 PikPak 的「已连接的应用」。
              </p>
            ) : (
              <>
                <dl>
                  {[
                    ['连接状态', '已连接'],
                    ['授权设备', 'NAS File Center'],
                    ['访问权限', '仅读取文件'],
                    ['网络代理', p.proxy],
                    ['默认存放位置', localRoot || '未配置'],
                  ].map(([k, v]) => (
                    <div key={k}>
                      <dt>{k}</dt>
                      <dd>
                        {v === '已连接' && <i />}
                        {v}
                      </dd>
                    </div>
                  ))}
                </dl>
                {manage && (
                  <p>
                    {busy ? '请等待传输完成或取消复制，再断开连接。' : '断开连接会清除本机登录信息。'}你也可以在
                    PikPak 的「账号与安全 → 已连接的应用」中撤销授权。
                  </p>
                )}
              </>
            )}
          </div>
          <div className="pp-modal-actions">
            {instruct ? (
              <Btn
                variant="primary"
                disabled={p.busy || !p.ready}
                onClick={() => (p.phase === 'start' ? p.begin() : p.open(''))}
              >
                {p.phase === 'start' ? '开始授权' : '知道了'}
              </Btn>
            ) : manage ? (
              <>
                <Btn
                  variant="ghost"
                  className="pp-red"
                  disabled={busy || p.busy}
                  onClick={() => p.open('disconnect')}
                >
                  断开连接
                </Btn>
                <Btn onClick={() => p.open('')}>完成</Btn>
              </>
            ) : (
              <>
                <Btn onClick={() => p.open('manage')}>取消</Btn>
                <Btn variant="danger" disabled={busy} loading={p.busy} onClick={p.disconnect}>
                  确认断开
                </Btn>
              </>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
