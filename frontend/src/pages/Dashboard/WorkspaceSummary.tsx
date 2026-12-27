import { useEffect, useRef, useState } from 'react';
import { Film, Image, FileText, HardDrive, X } from 'lucide-react';

import { useDirectorySample } from './FolderReel';
import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import { formatBytes } from '../../utils/format';
import { EntryThumbnail, FileName } from './WorkspaceEntries';
import type { DirectoryItem, User } from '../../types';
import type { RemovalReceipt } from './WorkspaceSelectionReview';

interface SummaryProps {
  selected: ReadonlyMap<string, DirectoryItem>;
  onRemove: (file: DirectoryItem) => void;
  onClear: () => void;
  receipt?: RemovalReceipt;
  onUndo: (receipt: RemovalReceipt) => void;
  actionsRef: (node: HTMLDivElement | null) => void;
}

/** The selection and directory controls have distinct scopes and never coexist. */
export function WorkspaceSummary({ selected, onRemove, onClear, receipt, onUndo, actionsRef }: SummaryProps) {
  const items = [...selected.values()];
  const images = items.filter(item => mediaThumbnailKind(item.path) === 'image').length;
  const videos = items.filter(item => mediaThumbnailKind(item.path) === 'video').length;
  const other = items.length - images - videos;
  const unknown = items.some(item => item.size == null);
  const size = formatBytes(items.reduce((sum, f) => sum + (f.size ?? 0), 0));
  const [limit, setLimit] = useState(32);
  return <div className="paper-picked">
    <header><strong>已选文件 <i>{items.length.toLocaleString()}</i></strong>
      {!!items.length && <button type="button" onClick={onClear}>清空选择</button>}
    </header>
    <div className="paper-picked-body">
      {items.length ? <>
        <div className="paper-picked-stack">{items.slice(-3).map(item =>
          <MediaThumbnail key={item.path} path={item.path} kind="file" size="cover" />)}</div>
        <dl className="paper-picked-stats">
          {!!images && <div><dt><Image size={14} />图片</dt><dd>{images.toLocaleString()} 张</dd></div>}
          {!!videos && <div><dt><Film size={14} />视频</dt><dd>{videos.toLocaleString()} 个</dd></div>}
          {!!other && <div><dt><FileText size={14} />其他</dt><dd>{other.toLocaleString()} 个</dd></div>}
          <div><dt><HardDrive size={14} />总大小</dt><dd>{unknown ? '部分未知' : size}</dd></div>
        </dl>
        {items.slice(0, limit).map(item => <div className="paper-picked-row" key={item.path} title={item.path}>
          <EntryThumbnail entry={item} /><FileName name={item.name} /><small>{item.size == null ? '未知' : formatBytes(item.size)}</small>
          <button type="button" aria-label={`移出 ${item.name}`} onClick={() => onRemove(item)}><X size={15} /></button>
        </div>)}
        {items.length > limit && <button type="button" className="paper-picked-more" onClick={() => setLimit(n => n + 32)}>继续显示</button>}
      </> : <div className="paper-picked-empty">选择要处理的文件</div>}
    </div>
    {receipt && !receipt.restored && <div className="paper-picked-undo"><span>已移出 {receipt.file.name}</span>
      <button type="button" onClick={() => onUndo(receipt)}>撤销</button></div>}
    <div ref={actionsRef} className="paper-picked-actions" />
  </div>;
}

/** Only fetch a bounded first page after the user expands the mobile directory sheet. */
export function DirectoryChildren({ path, account }: { path: string; account: User['id'] | null }) {
  const root = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const sheet = root.current?.closest('[data-sheet-detent]');
    if (!sheet || typeof MutationObserver === 'undefined') return;
    const sync = () => setExpanded(sheet.getAttribute('data-sheet-detent') === 'full');
    const observer = new MutationObserver(sync);
    observer.observe(sheet, { attributes: true, attributeFilter: ['data-sheet-detent'] });
    sync();
    return () => observer.disconnect();
  }, []);
  const query = useDirectorySample(path, account, expanded);
  return <section ref={root} className="paper-directory-sample" hidden={!expanded}>
    <h3>目录内容 {query.data && <small>{query.data.total.toLocaleString()} 项</small>}</h3>
    {query.isError ? <button type="button" onClick={() => void query.refetch()}>重新读取目录</button> :
      query.isPending ? <span role="status">正在读取…</span> : !query.data.items.length ? <p>此目录为空</p> : <>
        {query.data.items.map(item => <div key={item.path} title={item.name}><EntryThumbnail entry={item} />
          <FileName name={item.name} /><small>{item.size == null ? '—' : formatBytes(item.size)}</small></div>)}
        {query.data.has_more && <small>打开目录可查看全部内容</small>}
      </>}
  </section>;
}
