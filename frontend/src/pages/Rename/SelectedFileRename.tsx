import { useId, useState, type ReactNode } from 'react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import { ConsoleIcon } from '../../components/ui/ConsoleIcon';
import { MediaThumbnail, mediaThumbnailKind } from '../../components/ui/MediaThumbnail';
import type { WorkspaceRenameSelection } from '../../utils/advancedRenameSafety';
import { formatBytes } from '../../utils/format';
import type { RenameProposal } from '../../types';

/** Match the final suffix used by the Python planner for regular files. */
function affixedName(name: string, prefix: string, suffix: string) {
  const dot = name.lastIndexOf('.');
  const split = dot > 0 && dot < name.length - 1 ? dot : name.length;
  const stem = name.slice(0, split);
  const extension = name.slice(split);
  return { stem, extension, target: prefix + stem + suffix + extension };
}

/** Only the inserted text is highlighted. Preserve case, punctuation and literal spaces. */
function AffixedFilename({ name, prefix, suffix, label }: {
  name: string; prefix: string; suffix: string; label?: string;
}) {
  const { stem, extension, target } = affixedName(name, prefix, suffix);
  return <code className="nfc-rename-affixed-name" title={target} aria-label={label}>
    {prefix && <mark>{prefix}</mark>}{stem}{suffix && <mark>{suffix}</mark>}{extension}
  </code>;
}

/** Highlight an authoritative result only when the literal affix rule reproduces it exactly. */
export function highlightedAffixes(source: string, display: string, prefix: string, suffix: string): ReactNode {
  const { stem, extension, target } = affixedName(source.slice(source.lastIndexOf('/') + 1), prefix, suffix);
  const slash = display.lastIndexOf('/');
  if (target !== display.slice(slash + 1)) return display;
  return <span className="nfc-rename-affixed-name">{display.slice(0, slash + 1)}
    {prefix && <mark>{prefix}</mark>}{stem}{suffix && <mark>{suffix}</mark>}{extension}
  </span>;
}

interface Props {
  selection: WorkspaceRenameSelection;
  prefix: string;
  suffix: string;
  advanced: boolean;
  invalidAffix: boolean;
  proposals: RenameProposal[] | null;
  affixControls: ReactNode;
  advancedControls: ReactNode;
  actions: ReactNode;
}

const rowsPerPage = 30;

/** Bind the example and its file rail to the same item, independently of the formal preview. */
export function SelectedFileRename({ selection, prefix, suffix, advanced, invalidAffix, proposals,
  affixControls, advancedControls, actions }: Props) {
  const [index, setIndex] = useState(0);
  const [extraOpen, setExtraOpen] = useState(false);
  const extraId = useId();
  const { paths, sizes } = selection;
  const source = paths[index];
  const name = source.slice(source.lastIndexOf('/') + 1);
  const start = Math.floor(index / rowsPerPage) * rowsPerPage;
  const total = sizes?.reduce<number | null>((sum, size) =>
    sum === null || size === null ? null : sum + size, 0);
  const official = advanced && proposals ? proposals.find(item => item.source === source) : undefined;
  let sample: ReactNode = <AffixedFilename name={name} prefix={prefix} suffix={suffix} label="样例的新文件名" />;
  if (invalidAffix) sample = <span className="nfc-rename-sample-note">文件名不能包含路径分隔符或空字符</span>;
  else if (advanced) {
    sample = official && !official.conflict
      ? <code>{official.target.slice(official.target.lastIndexOf('/') + 1)}</code>
      : <span className="nfc-rename-sample-note">{official?.conflict_reason ??
        (proposals ? '此文件没有改名提议' : '请预览全部文件以核对组合规则')}</span>;
  }
  return <section className="nfc-rename-selected-layout" aria-label="所选文件命名规则">
    <div className="nfc-rename-selected-editor">
      <header><h2><ConsoleIcon name="sliders" size={16} />命名规则</h2>
        <ConsoleButton size="sm" variant="ghost" aria-controls={extraId} aria-expanded={extraOpen}
          onClick={() => setExtraOpen(!extraOpen)}>高级规则{advanced && ' · 已启用'}</ConsoleButton></header>
      {affixControls}
      <section className="nfc-rename-live-sample" aria-label="文件名样例">
        <header><strong><ConsoleIcon name="file-search" size={15} />{advanced ? '组合规则样例' : '实时样例'}</strong>
          <div className="nfc-rename-sample-controls">
            <ConsoleButton size="sm" aria-label="上一个样例" disabled={paths.length === 1}
              onClick={() => setIndex((index + paths.length - 1) % paths.length)} leadingIcon={<ConsoleIcon name="chevron-left" size={14} />} />
            <span>{index + 1} / {paths.length}</span>
            <ConsoleButton size="sm" aria-label="下一个样例" disabled={paths.length === 1}
              onClick={() => setIndex((index + 1) % paths.length)} leadingIcon={<ConsoleIcon name="chevron-right" size={14} />} />
          </div></header>
        <div className="nfc-rename-live-pair">
          <div><small>原文件名</small><code title={name}>{name}</code></div>
          <ConsoleIcon name="arrow-right" size={18} />
          <div aria-live="polite" aria-atomic="true"><small>改名后</small>{sample}</div>
        </div>
      </section>
      <div className="nfc-rename-extra-rules" id={extraId} hidden={!extraOpen}>{advancedControls}</div>
      <footer><small><ConsoleIcon name={advanced ? 'sliders' : 'lock'} size={13} />{advanced ? '使用组合规则' : '保留原扩展名'}</small>{actions}</footer>
    </div>
    <aside className="nfc-rename-selected-files" aria-label="所选文件">
      <header><h2><ConsoleIcon name="image" size={16} />所选文件</h2><span>{total == null ? '大小未知' : formatBytes(total)}</span></header>
      <ul>{paths.slice(start, start + rowsPerPage).map((path, offset) => {
        const i = start + offset;
        const filename = path.slice(path.lastIndexOf('/') + 1);
        const media = mediaThumbnailKind(path);
        const type = media === 'image' ? '图片' : media === 'video' ? '视频' : '文件';
        return <li key={path}><button type="button" aria-pressed={i === index} onClick={() => setIndex(i)}>
          <MediaThumbnail path={path} kind="file" />
          <span className="nfc-rename-file-label"><strong title={filename}>{filename}</strong><small>{type}</small></span>
          <span className="nfc-rename-file-size">{sizes?.[i] == null ? '—' : formatBytes(sizes[i])}</span>
        </button></li>;
      })}</ul>
      {paths.length > rowsPerPage && <div className="nfc-rename-file-pages">
        <ConsoleButton size="sm" disabled={!start} onClick={() => setIndex(start - rowsPerPage)}>上一页</ConsoleButton>
        <span>{start + 1}–{Math.min(start + rowsPerPage, paths.length)} / {paths.length}</span>
        <ConsoleButton size="sm" disabled={start + rowsPerPage >= paths.length} onClick={() => setIndex(start + rowsPerPage)}>下一页</ConsoleButton>
      </div>}
    </aside>
  </section>;
}
