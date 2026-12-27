import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Folder, FolderTree, History, Star } from 'lucide-react';

import { directoryHistoryKey, filesystemApi } from '../../api/filesystem';
import { useAuth } from '../../contexts/AuthContext';

export const places = [
  { key: 'roots', label: '存储位置', icon: FolderTree },
  { key: 'favorites', label: '收藏', icon: Star },
  { key: 'recent', label: '最近使用', icon: History },
] as const;
export type Place = typeof places[number]['key'];

/** Mount only the expanded list. Account-scoped keys share the file workspace's cached results. */
export function FolderShortcuts({ place, onNavigate }: { place: Place; onNavigate: () => void }) {
  const { user } = useAuth();
  const paths = useQuery({
    queryKey: ['filesystem', 'mounts', user?.id],
    queryFn: () => filesystemApi.listDirectory(undefined, true, 1, 1),
    enabled: place === 'roots', staleTime: 60_000,
  });
  const favorites = useQuery({
    queryKey: directoryHistoryKey('favorites', user?.id), queryFn: filesystemApi.listFavorites, enabled: place === 'favorites',
  });
  const recent = useQuery({
    queryKey: directoryHistoryKey('recent', user?.id, 8), queryFn: () => filesystemApi.listRecent(8), enabled: place === 'recent',
  });
  const result = place === 'roots' ? paths : place === 'favorites' ? favorites : recent;
  const items = place === 'roots' ? paths.data?.allowed_roots.map(path => ({ path, exists: true, label: path }))
    : place === 'favorites' ? favorites.data?.items : recent.data?.items;
  if (result.isError) return <button className="paper-places-retry" type="button" onClick={() => void result.refetch()}>读取失败，重试</button>;
  if (result.isPending || !items?.length) return <p role="status" className="paper-places-empty">
    {result.isPending ? '正在读取…' : place === 'favorites' ? '还没有收藏的目录' : place === 'recent' ? '还没有访问记录' : '暂无可用位置'}
  </p>;
  return <div className="paper-place-links">{items.map(item => {
    const label = ('label' in item && item.label) || item.path.split('/').filter(Boolean).pop() || item.path;
    if (!item.exists) return <span key={item.path} title={item.path}>{label} · 不可用</span>;
    return <Link key={item.path} to={'/dashboard?' + new URLSearchParams({ directory: item.path })} title={item.path} onClick={onNavigate}>
      <Folder size={15} aria-hidden="true" /><span>{label}</span>
    </Link>;
  })}</div>;
}
