import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';

import { feedbackNote } from './workspaceFeedback';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { filesystemApi } from '../../api/filesystem';
import { getStructuredApiError } from '../../api/errors';
import { copyExactText, copyUsingSelection, readClipboardWriter } from '../../utils/clipboard';
import type { User } from '../../types';

type Format = 'nas' | 'container';
type CopyAction = Format | 'default';

/** Open the format chooser on demand; the primary action always copies the literal path shown above it. */
export function WorkspaceCopyPath({ path, account }: { path: string; account: User['id'] | null }) {
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ action: CopyAction; text: string; ok: boolean } | null>(null);
  const region = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const attempt = useRef(0);
  const pendingFocus = useRef<'first' | 'last' | null>(null);
  const panelId = useId();
  const formats = useQuery({
    queryKey: ['filesystem', 'path-formats', account, path],
    queryFn: () => filesystemApi.pathFormats(path), enabled: open, retry: false, gcTime: 30_000,
  });
  const confirmed = formats.isSuccess && !formats.isFetching && formats.data?.container_path === path;
  const nas = confirmed ? formats.data.nas_path : null;
  const backendFailure = !formats.isFetching && (formats.isError || (formats.isSuccess && !confirmed));
  const missing = formats.isError && getStructuredApiError(formats.error).status === 404;

  useEffect(() => {
    return () => { attempt.current++; };
  }, []);
  useEffect(() => {
    if (!feedback?.ok) return;
    const timer = setTimeout(() => setFeedback(null), 2200);
    return () => clearTimeout(timer);
  }, [feedback]);
  useEffect(() => {
    if (!open) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !region.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [open]);
  useEffect(() => {
    if (!open || formats.isFetching || !pendingFocus.current) return;
    const options = panel.current?.querySelectorAll<HTMLButtonElement>('button[data-format]:not(:disabled)');
    if (options?.length) options[pendingFocus.current === 'first' ? 0 : options.length - 1].focus();
    pendingFocus.current = null;
  }, [open, formats.isFetching]);
  // Keep the newly opened choices above the fixed action bar, including in the phone's half-height sheet.
  useLayoutEffect(() => {
    const options = panel.current;
    if (!open || !options) return;
    const viewport = options.closest<HTMLElement>('.nfc-v2-sheet-body') ??
      options.closest<HTMLElement>('.nfc-file-workspace-detail-body');
    if (!viewport || viewport.scrollHeight <= viewport.clientHeight) return;
    const overlap = options.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom;
    if (overlap > 0) viewport.scrollTop += overlap + 6;
  }, [open, confirmed, backendFailure]);

  /** Ignore late completions after switching entries or starting a newer clipboard write. */
  async function copy(action: CopyAction, text: string) {
    const ticket = ++attempt.current;
    setFeedback(null);
    const copied = await copyExactText(text, {
      writer: readClipboardWriter(() => navigator.clipboard),
      fallback: value => copyUsingSelection(value, region.current ?? undefined),
    });
    if (ticket !== attempt.current) return;
    setFeedback({ action, text, ok: copied === 'copied' });
    if (copied === 'copied') feedbackNote(region.current, action === 'nas' ? '已复制 NAS 路径' : '已复制容器路径');
  }

  /** Use native tab order and support moving between the two rows with arrow keys. */
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      toggle.current?.focus({ preventScroll: true });
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const last = event.key === 'ArrowUp' || event.key === 'End';
    if (!open || formats.isFetching) {
      pendingFocus.current = last ? 'last' : 'first';
      setOpen(true);
      return;
    }
    const choices = [...(panel.current?.querySelectorAll<HTMLButtonElement>('button[data-format]:not(:disabled)') ?? [])];
    if (!choices.length) return;
    const index = choices.indexOf(document.activeElement as HTMLButtonElement);
    const next = index < 0 || event.key === 'Home' || event.key === 'End'
      ? last ? choices.length - 1 : 0 : (index + (last ? -1 : 1) + choices.length) % choices.length;
    choices[next].focus();
  }

  /** Only a successful write marks the specific control that initiated it. */
  function option(format: Format, label: string, value: string) {
    const copied = feedback?.action === format && feedback.text === value && feedback.ok;
    return <button key={format} type="button" data-format={format} data-copied={copied || undefined}
      aria-label={'复制' + (format === 'nas' ? ' NAS 路径' : '容器路径')} onClick={() => copy(format, value)}>
      <i><ConsoleIcon name={format === 'nas' ? 'hard-drive' : 'database'} size={16} /></i>
      <span><strong>{label}</strong><code>{value}</code></span>
      <ConsoleIcon name={copied ? 'check' : 'copy'} size={14} />
    </button>;
  }

  return <div className="nfc-workspace-path-copy" ref={region} data-open={open || undefined}
    onKeyDown={navigate} onBlur={event => {
      if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(false);
    }}>
    <div className="nfc-workspace-path-buttons">
      <button type="button" aria-label="复制路径" title="复制容器路径" onClick={() => copy('default', path)}>
        <ConsoleIcon name={feedback?.action === 'default' && feedback.ok ? 'check' : 'copy'} size={14} />复制路径
      </button><button ref={toggle} type="button" aria-label="选择路径格式" title="选择路径格式"
        aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => { pendingFocus.current = null; setOpen(value => !value); }}>
        <ConsoleIcon name="chevron-down" size={14} />
      </button>
    </div>
    {open && <div ref={panel} id={panelId} className="nfc-workspace-path-formats" role="group" aria-label="选择要复制的路径">
      <header>复制为</header>
      {nas && option('nas', 'NAS 路径', nas)}
      {!nas && <p role="status">{missing ? '此路径已不可用' : backendFailure ? '无法读取 NAS 路径' :
        confirmed ? '本目录未配置 NAS 路径映射' : '正在读取 NAS 路径…'}
        {backendFailure && !missing && <button type="button" aria-label="重试读取路径格式" onClick={() => { void formats.refetch(); }}>重试</button>}
      </p>}
      {option('container', '容器路径', path)}
    </div>}
    <span className={feedback && !feedback.ok ? 'nfc-file-workspace-copy-error' : 'nfc-file-workspace-path-status'}
      role="status">{feedback ? feedback.ok ? (feedback.action === 'nas' ? '已复制 NAS 路径' : '已复制容器路径')
        : '复制失败，请手动选择路径。' : ''}</span>
  </div>;
}
