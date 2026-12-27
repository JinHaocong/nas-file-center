import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Clock3,
  FileText,
  Film,
  Files,
  Boxes,
  CornerDownLeft,
  Image,
  Search,
  SearchX,
  Star,
  X,
} from 'lucide-react';

import { ConsoleIcon } from '../ui/ConsoleIcon';
import { MediaThumbnail } from '../ui/MediaThumbnail';
import { consoleNavigation, fileWorkspaceReturn } from './navItems';
import { useAuth } from '../../contexts/AuthContext';
import {
  directoryHistoryKey,
  filesystemApi,
  indexFileType,
  type IndexFileType as FileType,
} from '../../api/filesystem';
import { formatBytes } from '../../utils/format';

type Scope = 'all' | 'tools' | 'directories' | 'files' | 'favorites' | 'recent';
type ResultKind = Exclude<Scope, 'all'>;
const fileTypes = [
  ['any', '全部类型', Files],
  ['image', '图片', Image],
  ['video', '视频', Film],
  ['document', '文档', FileText],
  ['other', '其他', Boxes],
] as const;
const noHistory: string[] = [];
const scopeKey = (scope: Scope, type: FileType) => (scope === 'files' ? `${scope}/${type}` : scope);
interface Position {
  top: number;
  selected?: string;
  keyboard: boolean;
}

interface Result {
  id: string;
  kind: ResultKind;
  title: string;
  description: string;
  detail?: string;
  icon: React.ReactNode;
  href: string;
  terms?: string;
  fileType?: FileType;
  reason?: string;
}
const scopes: [Scope, string][] = [
  ['all', '全部'],
  ['tools', '工具'],
  ['directories', '目录'],
  ['files', '文件'],
  ['favorites', '收藏'],
  ['recent', '最近'],
];
const leaf = (path: string) => path.split('/').filter(Boolean).pop() || path;
const parentPath = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
const folderHref = (path: string) => '/dashboard?' + new URLSearchParams({ directory: path });
const fileHref = (path: string) => '/dashboard?' + new URLSearchParams({ directory: parentPath(path), selected: path });
const normalize = (s: string) => s.toLocaleLowerCase().normalize('NFKC');

const toolHints: Record<string, string> = {
  '/batch?operation=media-organize': '照片 视频 图片 归档 分类',
  '/tasks': '记录 队列 日志 任务管理',
  '/rename': '批量改名 名称 文件',
  '/indexes': '目录索引 数据库',
  '/media-dedupe': '相似图片 视频 查重',
  '/scans': '扫描 重复文件 查重',
  '/settings': '外观 主题 纸船 设置 权限',
  '/organizer': '目录归类',
  '/quarantine': '回收站 恢复 撤销',
  '/directory-diff': '比对 文件夹',
  '/dashboard': '目录 文件夹 浏览',
};
const toolItems: Result[] = [
  ...consoleNavigation.map((item) => ({
    id: item.path,
    kind: 'tools' as const,
    title: item.label,
    description:
      item.path === '/batch?operation=media-organize'
        ? '按目录预览照片和视频的整理方案'
        : item.path === '/tasks'
          ? '查看进度、执行记录和日志'
          : item.path === '/organizer'
            ? '管理目录结构与整理规则'
            : '打开' + item.label,
    terms: toolHints[item.path],
    icon: <ConsoleIcon name={item.icon} size={20} />,
    href: item.path,
  })),
  {
    id: 'album',
    kind: 'tools',
    title: '相册整理',
    description: '按拍摄月份归档，保留实况配对',
    icon: <Image size={20} />,
    href: '/batch?operation=media-organize&mode=album',
  },
  {
    id: 'safety',
    kind: 'tools',
    title: '安全与授权',
    description: '查看允许访问的目录和文件操作权限',
    icon: <ConsoleIcon name="shield-check" size={20} />,
    href: '/settings#safety',
  },
  {
    id: 'appearance',
    kind: 'tools',
    title: '场景与动效',
    description: '切换时段、动效和列表密度',
    icon: <ConsoleIcon name="sun" size={20} />,
    href: '/settings#appearance',
  },
];

function Mark({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const escaped = query.split(/\s+/u).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return (
    <>
      {text
        .split(new RegExp(`(${escaped.join('|')})`, 'iu'))
        .map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part))}
    </>
  );
}

function folder(path: string, kind: ResultKind = 'directories', name?: string): Result {
  return {
    kind,
    id: kind + path,
    title: name || leaf(path),
    description: parentPath(path),
    terms: path,
    icon: <MediaThumbnail path={path} kind="directory" />,
    href: folderHref(path),
  };
}

/** Local commands stay usable even when the NAS cannot be reached. */
function useSearchResults(scope: Scope, query: string, composing: boolean, fileType: FileType) {
  const { user } = useAuth();
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    if (composing) return;
    const timer = window.setTimeout(() => setDebounced(query), query ? 240 : 0);
    return () => window.clearTimeout(timer);
  }, [query, composing]);
  const all = scope === 'all';
  const history = all || scope === 'favorites';
  const visits = all || scope === 'recent' || scope === 'files';
  const client = useQueryClient();
  // Login/logout clears this in-memory cache. Only use entries revalidated by the current results.
  const historyKey = ['filesystem', 'opened-results', user?.id, user?.role];
  const opened = client.getQueryData<string[]>(historyKey) ?? noHistory;
  const remember = (href: string) =>
    client.setQueryData(historyKey, [href, ...opened.filter((other) => other !== href)].slice(0, 8));
  const favorites = useQuery({
    queryKey: directoryHistoryKey('favorites', user?.id),
    queryFn: filesystemApi.listFavorites,
    enabled: history,
    retry: false,
  });
  const recent = useQuery({
    queryKey: directoryHistoryKey('recent', user?.id, 8),
    queryFn: () => filesystemApi.listRecent(8),
    enabled: visits,
    retry: false,
  });
  const lookup = all || scope === 'directories' || scope === 'files' || (scope === 'recent' && opened.length > 0);
  const kind =
    scope === 'directories' ? 'directory' : scope === 'files' || (all && !query && !opened.length) ? 'file' : 'all';
  const limit = all ? (query || opened.length ? 10 : 2) : 24;
  const requestedType = scope === 'files' ? fileType : 'any';
  const pending = composing || query !== debounced;
  const tooMany = new Set(query.split(/\s+/u)).size > 12;
  const index = useQuery({
    queryKey: ['filesystem', 'index-search', user?.id, user?.role, kind, limit, query, requestedType],
    queryFn: ({ signal }) => filesystemApi.searchIndex(query, kind, limit, signal, requestedType),
    enabled: lookup && !pending && !tooMany,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const { groups, typeCounts } = useMemo(() => {
    const words = normalize(query).split(/\s+/u).filter(Boolean);
    const matches = (item: Result) => {
      const content = normalize([item.title, item.description, item.terms].join(' '));
      return words.every((word) => content.includes(word));
    };
    const items = !pending && !index.isError ? (index.data?.items ?? []) : [];
    const directories = items.filter((item) => item.type === 'directory').map((item) => folder(item.path));
    const saved = (favorites.isError ? [] : (favorites.data?.items ?? []))
      .filter((item) => item.exists)
      .map((item) => {
        const result = folder(item.path, 'favorites', item.label || undefined);
        const child = query && !matches(result) && directories.find((d) => d.description === item.path);
        if (child) result.description = `包含「${child.title}」`;
        return result;
      })
      .filter(matches);
    const last = (recent.isError ? [] : (recent.data?.items ?? []))
      .filter((item) => item.exists)
      .map((item) => folder(item.path, 'recent'))
      .filter(matches);
    const nameMatch = (item: Result) => words.length && words.every((word) => normalize(item.title).includes(word));
    function directMatch(item: Result) {
      if (!nameMatch(item)) return 0;
      const title = normalize(item.title);
      if (title === normalize(query)) return 3;
      return title.replace(/\.[^.]+$/u, '') === normalize(query) ? 2 : 1;
    }
    const visited = recent.isError
      ? []
      : (recent.data?.items ?? []).filter((item) => item.exists).map((item) => item.path);
    const rank = (list: string[], value: string) => (list.includes(value) ? list.length - list.indexOf(value) : 0);
    const allFiles: Result[] = items
      .filter((item) => item.type === 'file')
      .map((item): Result => {
        const title = item.name;
        const byName = words.some((word) => normalize(title).includes(word));
        return {
          kind: 'files',
          id: item.path,
          title,
          description: parentPath(item.path),
          fileType: indexFileType(title),
          reason: !query
            ? undefined
            : normalize(title) === normalize(query)
              ? '完全匹配'
              : byName
                ? '文件名匹配'
                : '路径匹配',
          detail: item.size == null ? undefined : formatBytes(item.size),
          icon: <MediaThumbnail path={item.path} kind="file" />,
          href: fileHref(item.path),
        };
      })
      .sort(
        (a, b) =>
          directMatch(b) - directMatch(a) ||
          rank(opened, b.href) - rank(opened, a.href) ||
          rank(visited, b.description) - rank(visited, a.description),
      );
    // No global counts are exposed by the index. Do not infer zero from a truncated candidate set.
    const typeCounts = Object.fromEntries(
      fileTypes.map(([key]) => {
        if (!index.data || index.isError || index.data.incomplete) return [key, undefined];
        if (key === requestedType) return [key, `${allFiles.length}${index.data.truncated ? '+' : ''}`];
        if (requestedType !== 'any' || index.data.truncated) return [key, undefined];
        return [key, String(allFiles.filter((f) => f.fileType === key).length)];
      }),
    );
    const tools = toolItems
      .filter(matches)
      .map((item) => ({ ...item, reason: query && !nameMatch(item) ? '关联工具' : undefined }));
    const accessible = [...allFiles, ...last, ...directories, ...tools, ...saved];
    const openedItems = opened.flatMap((href) => accessible.find((item) => item.href === href) ?? []);
    const visits = [...openedItems, ...last.filter((item) => !opened.includes(item.href))];
    const quick = [...visits, ...saved.filter((f) => !visits.some((item) => item.href === f.href))];
    const group = (title: string, items: Result[]) => ({ title, items });
    const result = (groups: { title: string; items: Result[] }[]) => ({ groups, typeCounts });
    if (scope !== 'all')
      return result([
        group(
          { tools: '全部工具', directories: '索引目录', files: '索引文件', favorites: '我的收藏', recent: '最近使用' }[
            scope
          ],
          { tools, files: allFiles, directories, favorites: saved, recent: visits }[scope],
        ),
      ]);
    if (!query) {
      const recentItems = quick.slice(0, 3);
      const isNew = (item: Result) => !recentItems.some((other) => other.href === item.href);
      return result([
        group('最近使用与收藏', recentItems),
        group(
          '常用工具',
          tools.filter((t) => ['/batch?operation=media-organize', '/tasks'].includes(t.id) && isNew(t)),
        ),
        group('索引文件', allFiles.filter(isNew).slice(0, 2)),
      ]);
    }
    const quickFolders = quick.filter((item) => item.kind !== 'tools' && item.kind !== 'files');
    const folders = directories.filter((item) => !quickFolders.some((f) => f.href === item.href));
    return result([
      group('文件', allFiles),
      group('最近使用与收藏', quickFolders),
      group('目录', folders),
      group('工具', tools),
    ]);
  }, [
    favorites.data,
    favorites.isError,
    recent.data,
    recent.isError,
    index.data,
    index.isError,
    pending,
    scope,
    query,
    requestedType,
    opened,
  ]);
  const failed = [history && favorites, visits && recent, lookup && !pending && index].filter(
    (request) => request && request.isError,
  );
  const loading =
    (lookup && !tooMany && (pending || index.isPending)) ||
    (history && favorites.isPending) ||
    (visits && recent.isPending);
  return {
    groups,
    typeCounts,
    remember,
    loading,
    failed,
    tooMany: lookup && tooMany,
    incomplete: lookup && index.data?.incomplete,
    truncated: lookup && index.data?.truncated && (query || !all),
  };
}

export function GlobalSearch({ close }: { close: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [composing, setComposing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);
  const [scope, setScope] = useState<Scope>('all');
  const [term, setTerm] = useState('');
  const [fileType, setFileType] = useState<FileType>('any');
  const positions = useRef(new Map<string, Position>());
  const restore = useRef<Position>();
  const waiting = useRef(false);
  const [selected, setSelected] = useState<string>();
  const [keyboard, setKeyboard] = useState(false);
  const query = term.trim();
  const { groups, loading, failed, tooMany, truncated, incomplete, typeCounts, remember } = useSearchResults(
    scope,
    query,
    composing,
    fileType,
  );
  const hits = groups.flatMap((group) => group.items);
  const current = Math.max(
    0,
    hits.findIndex((item) => item.href === selected),
  );
  useLayoutEffect(() => {
    if (restore.current) {
      if (loading || !list.current) return;
      list.current.scrollTop = restore.current.top;
      restore.current = undefined;
      return;
    }
    if (keyboard) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [keyboard, current, scope, fileType, loading]);
  function reset() {
    waiting.current = false;
    positions.current.clear();
    restore.current = undefined;
    setSelected(undefined);
    setKeyboard(false);
    list.current?.scrollTo(0, 0);
  }
  function switchScope(next: Scope, nextType: FileType = fileType) {
    input.current?.focus({ preventScroll: true });
    waiting.current = false;
    if (next === scope && nextType === fileType) return;
    positions.current.set(scopeKey(scope, fileType), { top: list.current?.scrollTop ?? 0, selected, keyboard });
    const saved = positions.current.get(scopeKey(next, nextType)) ?? { top: 0, keyboard: false };
    restore.current = saved;
    setSelected(saved.selected);
    setKeyboard(saved.keyboard);
    setScope(next);
    setFileType(nextType);
  }
  function choose(item: Result) {
    waiting.current = false;
    remember(item.href);
    close();
    const previous =
      location.pathname === '/dashboard' ? location.pathname + location.search : fileWorkspaceReturn(location.state);
    navigate(item.href, {
      state:
        item.kind === 'files'
          ? { fromIndexSearch: true }
          : previous && item.kind === 'tools'
            ? { fileWorkspaceReturn: previous }
            : undefined,
    });
  }
  // An immediate Enter after typing must wait for file matches to outrank local tool suggestions.
  useEffect(() => {
    if (!loading && waiting.current) {
      waiting.current = false;
      if (hits[current]) choose(hits[current]);
    }
  }, [loading]);
  function keys(event: React.KeyboardEvent) {
    if (composing || event.nativeEvent.isComposing) return;
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      if (hits.length) {
        waiting.current = false;
        setKeyboard(true);
        setSelected(hits[(current + (event.key === 'ArrowDown' ? 1 : -1) + hits.length) % hits.length].href);
      }
    } else if (event.key === 'Enter' && event.target === input.current) {
      event.preventDefault();
      event.stopPropagation();
      if (loading && !selected) waiting.current = true;
      else if (hits[current]) choose(hits[current]);
    }
  }
  let index = -1;
  return (
    <>
      <Dialog.Title className="finder-sr">全局搜索</Dialog.Title>
      <div className="finder-query">
        <Search size={22} strokeWidth={1.8} />
        <input
          ref={input}
          onKeyDown={keys}
          role="combobox"
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-controls="finder-results"
          aria-label="搜索工具、目录和文件"
          aria-expanded
          aria-autocomplete="list"
          aria-activedescendant={hits.length ? `finder-result-${current}` : undefined}
          placeholder="搜索工具、目录和文件"
          maxLength={180}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          value={term}
          onChange={(e) => {
            setTerm(e.target.value);
            reset();
          }}
        />
        {term && (
          <button
            className="finder-clear"
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              setTerm('');
              reset();
              input.current?.focus();
            }}
          >
            <X size={15} />
          </button>
        )}
        <Dialog.Close className="finder-cancel" aria-label="关闭搜索">
          <kbd>Esc</kbd>
          <span>取消</span>
        </Dialog.Close>
      </div>
      <div className="finder-scopes" role="group" aria-label="搜索范围">
        {scopes.map(([id, name]) => (
          <button
            type="button"
            key={id}
            aria-pressed={scope === id}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => switchScope(id)}
          >
            {name}
          </button>
        ))}
      </div>
      {scope === 'files' && (
        <div className="finder-types" role="group" aria-label="文件类型">
          {fileTypes.map(([id, label, Icon]) => (
            <button
              type="button"
              key={id}
              data-type={id}
              aria-pressed={fileType === id}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => switchScope('files', id)}
            >
              <Icon size={15} strokeWidth={1.8} />
              {label}
              {!loading && typeCounts[id] !== undefined && <span>{typeCounts[id]}</span>}
            </button>
          ))}
        </div>
      )}
      <div ref={list} className="finder-results" data-keyboard={keyboard}>
        <div role="listbox" id="finder-results" aria-label="搜索结果">
          {groups.map(
            (g) =>
              !!g.items.length && (
                <section key={g.title} role="group" aria-label={g.title}>
                  <h3>
                    {g.title}
                    <span>{g.items.length}</span>
                  </h3>
                  {g.items.map((item) => {
                    const i = ++index;
                    const folder = item.kind !== 'files' && item.kind !== 'tools';
                    return (
                      <button
                        role="option"
                        aria-selected={i === current}
                        id={`finder-result-${i}`}
                        type="button"
                        key={item.id}
                        tabIndex={-1}
                        onPointerMove={(e) => {
                          if (e.pointerType === 'mouse' && (e.movementX || e.movementY)) {
                            setKeyboard(false);
                            setSelected(item.href);
                          }
                        }}
                        onClick={() => choose(item)}
                      >
                        <i className={'finder-img' + (folder ? ' finder-folder' : '')}>{item.icon}</i>
                        <span className="finder-result-copy">
                          <strong>
                            <Mark text={item.title} query={query} />
                          </strong>
                          <small>
                            <Mark text={item.description} query={query} />
                          </small>
                        </span>
                        {item.kind === 'favorites' && (
                          <Star className="finder-star" size={15} fill="currentColor" aria-label="收藏" />
                        )}
                        {item.kind === 'recent' && <Clock3 size={15} aria-label="最近使用" />}
                        {item.reason && <span className="finder-match">{item.reason}</span>}
                        {item.detail && <span className="finder-size">{item.detail}</span>}
                        <span className="finder-open">
                          {i === current ? <CornerDownLeft size={16} /> : <ChevronRight size={15} />}
                        </span>
                      </button>
                    );
                  })}
                </section>
              ),
          )}
        </div>
        {incomplete && (
          <p className="finder-retry" role="status">
            部分索引尚未核对，请缩小搜索范围或更新索引
          </p>
        )}
        {!!failed.length && (
          <div className="finder-retry" role="status">
            部分结果暂时无法读取
            <button type="button" onClick={() => failed.forEach((request) => request && void request.refetch())}>
              重试
            </button>
          </div>
        )}
        {tooMany && (
          <p className="finder-retry" role="status">
            查找索引时最多支持 12 个关键词
          </p>
        )}
        {!hits.length && !loading && !incomplete && !tooMany && !failed.length && (
          <div className="finder-empty">
            <SearchX size={32} />
            <strong>
              {scope === 'files' && fileType !== 'any'
                ? `没有匹配的${fileTypes.find((t) => t[0] === fileType)?.[1]}`
                : query
                  ? '没有匹配的结果'
                  : '此分类暂无项目'}
            </strong>
            <p>
              {scope === 'tools'
                ? '换个工具名称试试。'
                : scope === 'favorites' || scope === 'recent'
                  ? '切换到其他范围继续查找。'
                  : '可以换个关键词，或在「文件索引」中更新目录。'}
            </p>
            <button
              type="button"
              onClick={() => {
                if (scope === 'files' && fileType !== 'any') {
                  switchScope('files', 'any');
                  return;
                }
                setTerm('');
                switchScope('all');
                reset();
              }}
            >
              {scope === 'files' && fileType !== 'any' ? '查看全部类型' : '返回全部'}
            </button>
          </div>
        )}
      </div>
      <footer className="finder-search-foot">
        <span>
          <kbd>
            <ArrowUp size={13} />
          </kbd>
          <kbd>
            <ArrowDown size={13} />
          </kbd>
          选择
        </span>
        <span>
          <kbd>
            <CornerDownLeft size={13} />
          </kbd>
          打开
        </span>
        <small role="status">
          {loading ? '正在查找…' : truncated ? `已显示 ${hits.length} 项 · 可缩小范围` : `${hits.length} 项结果`}
        </small>
      </footer>
    </>
  );
}
