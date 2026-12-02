import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';

import { filesystemApi } from '../../api/filesystem';
import { ConsoleButton } from '../ui/ConsoleButton';
import { ConsoleIcon } from '../ui/ConsoleIcon';

import { isWithinDirectoryRoots } from './selection_model';

/** Match the latest literal input; changing text or scope immediately revokes the previous choice. */
export function usePastedDirectory(active: boolean, scope: string | undefined, account: string | number | null) {
  const [input, setInput] = useState('');
  const [settled, setSettled] = useState('');
  const [chosen, setChosen] = useState<{ input: string; scope?: string; account: typeof account; path: string } | null>(null);
  useEffect(() => {
    if (!active) {
      setInput('');
      setSettled('');
      setChosen(null);
      return;
    }
    const timer = setTimeout(() => setSettled(input), 220);
    return () => clearTimeout(timer);
  }, [active, input]);

  const entered = Boolean(input.trim());
  const current = active && entered && settled === input;
  const query = useQuery({
    queryKey: ['filesystem', 'resolve-directory', account, scope ?? null, settled],
    queryFn: () => filesystemApi.resolveDirectory(settled, scope),
    enabled: current, retry: false, gcTime: 30_000,
  });
  const ready = current && query.isSuccess && !query.isFetching;
  const matches = ready ? query.data.matches.filter(match =>
    isWithinDirectoryRoots(match.path, [match.root]) && (!scope || isWithinDirectoryRoots(match.path, [scope]))) : [];
  const selectedPath = chosen?.input === input && chosen.scope === scope && chosen.account === account ? chosen.path : undefined;
  const match = matches.length === 1 ? matches[0] : matches.find(item => item.path === selectedPath);
  const failed = current && query.isError && !query.isFetching;
  const pending = active && entered && !ready && !failed;

  /** Invalidate ambiguous radio choices synchronously, including an A → B → A edit. */
  function edit(text: string) {
    setChosen(null);
    setInput(text);
  }
  /** A choice belongs to this input, account and picker scope, even on a cache hit. */
  function choose(path: string) {
    setChosen({ input, scope, account, path });
  }
  return { input, edit, choose, matches, match, failed, pending, entered, retry: () => query.refetch() };
}

interface Props {
  lookup: ReturnType<typeof usePastedDirectory>;
  busy: boolean;
  onLocate: () => void;
}

/** Keep the mapped path visible before navigation; locating opens the directory for inspection. */
export function PastedDirectory({ lookup, busy, onLocate }: Props) {
  const fieldId = useId();
  const field = useRef<HTMLInputElement>(null);
  const { input, matches, match, failed, pending, entered } = lookup;
  const unique = matches.length === 1 ? matches[0] : undefined;
  const message = failed ? '无法匹配路径' : pending ? '正在匹配目录…' : unique ? '已匹配目录' :
    matches.length ? '选择要打开的位置' : entered ? '没有匹配的目录' : '等待输入路径';
  return <div className="nfc-directory-paste">
    <label htmlFor={fieldId}>NAS 路径</label>
    <div className="nfc-directory-paste-input">
      <ConsoleIcon name="link" size={15} />
      <input id={fieldId} ref={field} type="text" aria-label="NAS 路径" placeholder="例如 SATA/Else/2611"
        autoCapitalize="off" autoComplete="off" spellCheck={false} value={input} maxLength={4096} disabled={busy}
        onChange={event => lookup.edit(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (match && !busy) onLocate();
          }
        }} />
      {input && <ConsoleButton size="sm" variant="ghost" aria-label="清空粘贴路径" disabled={busy}
        leadingIcon={<ConsoleIcon name="x" size={14} />}
        onClick={() => { lookup.edit(''); field.current?.focus({ preventScroll: true }); }} />}
    </div>
    <section className="nfc-directory-match" data-match={unique ? 'unique' : undefined} aria-label="匹配结果">
      <header role="status"><strong><ConsoleIcon size={15}
        name={failed ? 'info' : unique ? 'check-circle' : matches.length ? 'folders' : 'search'} />{message}</strong>
        {!!matches.length && <small>{matches.length} 个位置</small>}</header>
      {unique ? <>
        <div className="nfc-directory-match-target"><span><ConsoleIcon name="folder-open" size={22} /></span>
          <div><code>{unique.path}</code><small>{unique.alias ? unique.alias + ' 挂载目录' : '容器目录'}</small></div></div>
        {unique.alias && <div className="nfc-directory-mount-hint"><ConsoleIcon name="link" size={13} />已配置映射
          <b>{unique.alias}</b><ConsoleIcon name="arrow-right" size={13} /><code>{unique.root}</code></div>}
      </> : matches.length ? <div className="nfc-directory-match-choices" role="radiogroup" aria-label="匹配到的目录">
        {matches.map(item => <label key={item.path} data-picked={match?.path === item.path || undefined}>
          <input type="radio" name={fieldId + '-match'} value={item.path} disabled={busy} checked={match?.path === item.path}
            onChange={() => lookup.choose(item.path)} />
          <span><strong>{item.alias || item.root}</strong><code>{item.path}</code></span><ConsoleIcon name="hard-drive" size={15} />
        </label>)}
      </div> : failed ? <ConsoleButton variant="ghost" size="sm" aria-label="重试匹配路径" disabled={busy}
        leadingIcon={<ConsoleIcon name="refresh" size={14} />} onClick={() => { void lookup.retry(); }}>重试</ConsoleButton>
        : !pending && <p>{entered ? '请核对路径或挂载名称，再试一次。' : '可粘贴 NAS 路径或容器中的完整目录路径。'}</p>}
    </section>
  </div>;
}
