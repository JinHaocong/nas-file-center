import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { cloudFilesApi, type CloudEntry, type CloudFileProvider } from '../../api/cloudFiles';
import { getStructuredApiError } from '../../api/errors';
import { cloudChildPath, describeCloudFile, displayBytes } from './presentation';

export interface PikBrowserAccess {
  linkKey: string;
  refresh: () => void;
}

/** The copy preview must use the same binding and expiry checks as the file browser. */
export function cloudDirectoryQuery(provider: CloudFileProvider, remote: string | undefined, path: string,
  pik?: PikBrowserAccess) {
  return {
    queryKey: ['cloud-files', 'entries', provider, provider === 'pikpak' ? pik?.linkKey : remote, path],
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      if (provider !== 'pikpak') return cloudFilesApi.entries(provider, remote, path);
      if (!pik?.linkKey) throw Error('请先连接 PikPak。');
      try {
        return await cloudFilesApi.entries(provider, undefined, path, pik.linkKey);
      } catch (error) {
        if (!signal.aborted && getStructuredApiError(error).code === 'PIKPAK_REVOKED') pik.refresh();
        throw error;
      }
    },
    staleTime: 5_000, retry: false,
    ...(provider === 'pikpak' && { gcTime: 0 }),
  };
}

interface Props {
  entries: CloudEntry[];
  provider: CloudFileProvider;
  remote?: string;
  path: string;
  destination: string;
  previousDestination?: string;
  enabled?: boolean;
  pik?: PikBrowserAccess;
}

const pageSize = 30;

/** Mark only the newly chosen middle of a destination, leaving shared ancestors and trailing names quiet. */
function ProjectedPath({ destination, previous, entry }: { destination: string; previous?: string; entry: CloudEntry }) {
  const parts = destination.split('/').filter(Boolean);
  const old = (previous ?? destination).split('/').filter(Boolean);
  let start = 0;
  let end = parts.length;
  while (start < end && parts[start] === old[start]) start++;
  let oldEnd = old.length;
  while (end > start && oldEnd > start && parts[end - 1] === old[oldEnd - 1]) { end--; oldEnd--; }
  const path = (segments: string[]) => segments.map(segment => '/' + segment).join('');
  const leaf = '/' + entry.name + (entry.kind === 'directory' ? '/' : '');
  return <code className="nfc-cloud-projected-path" title={path(parts) + leaf}>
    {path(parts.slice(0, start))}{end > start && <mark key={destination}>{path(parts.slice(start, end))}</mark>}
    {path(parts.slice(end))}<strong>{leaf}</strong>
  </code>;
}

/** Use selected root counts unless the open single folder has returned its actual direct children. */
function projectionCount(entries: CloudEntry[], children?: CloudEntry[]) {
  const folders = entries.filter(entry => entry.kind === 'directory').length;
  if (folders === 1 && entries.length === 1 && children) {
    const onlyFiles = children.every(entry => entry.kind === 'file');
    return `1 个目录 · ${children.length} 个${onlyFiles ? '文件' : '直属条目'}`;
  }
  return [folders ? `${folders} 个目录` : '', entries.length > folders ? `${entries.length - folders} 个文件` : ''].filter(Boolean).join(' · ');
}

/** Display the native copy layout from read-only source listings, expanding deeper folders only on demand. */
export function CloudCopyProjection({ entries, provider, remote, path, destination, previousDestination, enabled = true, pik }: Props) {
  const [open, setOpen] = useState<string[]>(() => entries.length === 1 && entries[0].kind === 'directory' ? [cloudChildPath(path, entries[0].name)] : []);
  const [limits, setLimits] = useState(() => new Map<string, number>());
  const listings = useQueries({ queries: open.map(dir => ({
    ...cloudDirectoryQuery(provider, remote, dir, pik), enabled,
  })) });
  const byPath = new Map(open.map((dir, i) => [dir, listings[i]]));
  const selectedRoot = entries.length === 1 && entries[0].kind === 'directory' ? byPath.get(cloudChildPath(path, entries[0].name)) : undefined;

  /** Stop observing a collapsed folder and all of its descendants; their data stays in the query cache. */
  function toggle(dir: string) {
    setOpen(current => current.includes(dir) ? current.filter(value => value !== dir && !value.startsWith(dir + '/')) : [...current, dir]);
  }

  /** Limit each expanded level separately so a large selection cannot force its entire subtree into the DOM. */
  function renderEntries(rows: CloudEntry[], parent: string, root = false) {
    const limit = limits.get(parent) ?? pageSize;
    return <ul className={root ? 'nfc-cloud-copy-selection' : 'nfc-cloud-copy-children'}>
      {rows.slice(0, limit).map(entry => {
        const dir = cloudChildPath(parent, entry.name);
        const query = byPath.get(dir);
        const directory = entry.kind === 'directory';
        const glyph = directory && query ? 'folder-open' : describeCloudFile(entry.name, directory).icon;
        const label = <><ConsoleIcon name={glyph} size={root ? 17 : 15} />
          {root ? <ProjectedPath destination={destination} previous={previousDestination} entry={entry} /> : <strong title={entry.name}>{entry.name}</strong>}</>;
        return <li key={entry.name}>
          {directory ? <button className="nfc-cloud-copy-branch" type="button" aria-expanded={Boolean(query)}
            aria-label={(query ? '收起 ' : '展开 ') + entry.name} onClick={() => toggle(dir)}>
            <ConsoleIcon name={query ? 'chevron-down' : 'chevron-right'} size={13} />{label}
          </button> : <div className="nfc-cloud-copy-leaf">{label}<small>{displayBytes(entry.size)}</small></div>}
          {query && (query.isError ? <div role="alert" className="nfc-cloud-copy-tree-message">无法读取目录内容
            <ConsoleButton variant="ghost" size="sm" aria-label={'重试读取 ' + entry.name} onClick={() => query.refetch()}>重试</ConsoleButton></div>
            : query.data ? query.data.items.length ? renderEntries(query.data.items, dir) : <p className="nfc-cloud-copy-tree-message">此目录为空</p>
              : <p className="nfc-cloud-copy-tree-message" role="status">正在读取目录内容…</p>)}
        </li>;
      })}
      {rows.length > limit && <li><ConsoleButton size="sm" variant="ghost" onClick={() => setLimits(current => new Map(current).set(parent, limit + pageSize))}>
        显示更多（{limit} / {rows.length}）</ConsoleButton></li>}
    </ul>;
  }

  return <section className="nfc-cloud-copy-tree" aria-label="复制后的目录结构"><header>
    <h3><ConsoleIcon name="git-compare" size={14} />复制后的目录结构</h3>
    <small>{projectionCount(entries, selectedRoot?.isSuccess ? selectedRoot.data.items : undefined)}</small>
  </header>{renderEntries(entries, path, true)}</section>;
}
