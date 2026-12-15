import { useMemo, useState } from 'react';
import { Check, GalleryHorizontalEnd, LockKeyhole, ShieldCheck } from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import type { Group, Review } from '../../api/mediaDedupe';
import { firstPair, missingPairLabel, PairReview, type Pair } from './PairReview';
import { PhotoPreview } from './PhotoPreview';
import { VideoPreview } from './VideoPreview';
import { chooseKeeper, directMatches, initialChoice, mediaBytes, validChoice, versionLetter, type Choice } from './reviewModel';

interface CompareProps {
  group: Group;
  previous?: Choice;
  busy: boolean;
  onChange: (choice: Choice) => void;
  onReview: (type: Exclude<Review['type'], 'reset'>, choice: Choice) => void;
}

/** Keep the legacy first-version layout for older reports and simple two-version groups. */
function comparisonEvidence(group: Group, focus: number) {
  const entry = group.versions[focus];
  if (group.kind !== 'video') return entry.evidence || group.evidence;
  const offset = Math.abs(entry.offset);
  const timing = offset ? '片头相差 ' + offset.toFixed(2) + ' 秒' :
    entry.duration === group.versions[0].duration ? '时长一致' : '起点一致';
  const pair = versionLetter(group, 0) + ' / ' + versionLetter(group, focus) + ' ';
  if (entry.evidence) return pair + timing + '。' + entry.evidence;
  const picture = entry.visual === null ? '' : '画面相关系数 ' + entry.visual.toFixed(4) + '，';
  const audio = entry.audio === null ? '' : '音频相似度 ' + (entry.audio * 100).toFixed(1) + '%，';
  return pair + picture + audio + timing + '。' + group.evidence;
}

/** Review in the original version order so letter labels and signed offsets agree. */
function orderedPair(a: number, b: number): Pair {
  return a < b ? [a, b] : [b, a];
}

export function Compare({ group, previous, busy, onChange, onReview }: CompareProps) {
  const video = group.kind === 'video';
  const live = group.kind === 'live';
  const paired = group.pairs !== undefined && group.versions.length > 2 && group.level !== 'exact';
  const matches = useMemo(() => directMatches(group), [group]);
  const [motion, setMotion] = useState(false);
  const [focus, setFocus] = useState(() => video ? Math.max(1, group.versions.findIndex(v => v.offset !== 0)) : 1);
  const [pair, setPair] = useState<Pair>(() => paired ? firstPair(group, matches) : [0, 1]);
  const [choice, setChoice] = useState(() => previous && group.versions.some(entry => entry.id === previous.keep_id)
    ? previous : initialChoice(group));
  const [switched, setSwitched] = useState(false);
  const keeperIndex = group.versions.findIndex(entry => entry.id === choice.keep_id);
  const keeper = group.versions[keeperIndex];
  const selected = new Set(choice.selected_ids);
  const total = group.versions.reduce((bytes, entry) => bytes + (selected.has(entry.id) ? entry.size : 0), 0);
  const direct = matches(group.versions[pair[0]], group.versions[pair[1]]);
  const canSelect = !paired || Boolean(direct && pair.includes(keeperIndex));
  const allowed = canSelect && validChoice(group, choice, matches);
  const keepLetter = versionLetter(group, keeperIndex);
  const missing = paired ? missingPairLabel(group) : '未比对';

  function update(next: Choice) {
    setChoice(next);
    onChange(next);
  }

  /** Inspecting a different pair cannot select a file or replace the keeper. */
  function compare(next: Pair) {
    setPair(next);
    setSwitched(false);
  }

  function setKeeper(index: number) {
    const entry = group.versions[index];
    const next = chooseKeeper(group, choice, entry);
    setSwitched(selected.size > 0 && !next.selected_ids.length);
    update(next);
    if (paired && !pair.includes(index)) {
      const neighbour = group.versions.findIndex(candidate => matches(entry, candidate));
      if (neighbour >= 0) setPair(orderedPair(index, neighbour));
    } else if (!paired && index > 0) setFocus(index);
  }

  function check(index: number) {
    if (busy) return;
    const entry = group.versions[index];
    const next = new Set(selected);
    if (!next.delete(entry.id)) {
      if (entry.protected || !matches(keeper, entry) || !canSelect || (paired && !pair.includes(index))) return;
      next.add(entry.id);
    }
    setSwitched(false);
    update({ ...choice, selected_ids: [...next] });
  }

  /** Live Photo playback uses the same pair IDs as the still comparison. */
  function toggleMotion(index: number) {
    if (!motion) {
      if (paired && !pair.includes(index)) compare(orderedPair(keeperIndex === index ? pair[0] : keeperIndex, index));
      if (!paired && index > 0) setFocus(index);
    }
    setMotion(!motion);
  }

  function advice() {
    if (switched) return '保留版本已切换，原勾选已清空。请重新核对。';
    if (!direct) return '切换到与保留版本匹配的素材，再选择待回收项。';
    if (!pair.includes(keeperIndex)) return '当前对比不含保留版本 ' + keepLetter + '，仅供查看。';
    return '保留 ' + keepLetter + '。逐对核对后，手动勾选要回收的版本。';
  }

  /** Only the inspected keeper pair can add a new selection. Previously checked rows can be cleared. */
  function disposition(index: number) {
    const entry = group.versions[index];
    const kept = entry.id === choice.keep_id;
    const chosen = selected.has(entry.id);
    if (entry.protected) return <span className="md-protected"><LockKeyhole size={13} />已有库保护</span>;
    if (paired && kept) return <span className="pair-fixed">
      {entry.id === group.recommended_id ? '画质优先' : '手动保留'}
    </span>;
    if (!kept && !matches(keeper, entry)) return <span className="pair-fixed"><LockKeyhole size={12} />{missing}</span>;
    if (paired && !chosen && (!canSelect || !pair.includes(index))) {
      return <button className="pair-go" onClick={() => compare(orderedPair(keeperIndex, index))}>与 {keepLetter} 对比</button>;
    }
    return <button className={'md-select-action' + (chosen ? ' chosen' : '')} role="checkbox"
      aria-checked={chosen} aria-label={'选择回收 ' + entry.name} onClick={() => check(index)} disabled={busy || kept}>
      <span className="md-tick">{chosen && <Check size={12} />}</span>
      {kept ? '已选保留' : live ? '整对回收' : '待回收'}
    </button>;
  }

  const rows = <div className="md-versions">
    {group.versions.map((entry, index) => {
      const kept = entry.id === choice.keep_id;
      const compareButton = !paired && index !== 0 && (video || group.versions.length > 2);
      const tag = versionLetter(group, index);
      return <div key={entry.id} className={'md-version' + (kept ? ' md-kept' : '')}
        data-active={compareButton && index === focus} data-viewed={paired && pair.includes(index)}>
        <div className="md-version-file">
          {compareButton ? <button className="md-letter" title={'对比版本 ' + tag}
            aria-pressed={index === focus} onClick={() => setFocus(index)}>{tag}</button> :
            <span className="md-letter">{tag}</span>}
          <div>
            <strong title={entry.name}>{entry.name}
              {live && entry.motion_name && <button className="md-motion" aria-pressed={motion}
                aria-label={motion ? '返回静态照片' : '对比配对视频 ' + entry.motion_name}
                title={motion ? '返回静态照片' : entry.motion_name}
                onClick={() => toggleMotion(index)}>
                {motion ? '返回照片' : '+ ' + entry.motion_name.split('.').pop()?.toUpperCase()}
              </button>}
            </strong>
            <span title={entry.folder}>{entry.folder}</span>
            {paired && <span className="pair-mobile-info">{entry.dimensions} · {mediaBytes(entry.size)}</span>}
          </div>
        </div>
        <div className="md-attributes"><strong>{entry.dimensions}</strong><span>{entry.detail}</span></div>
        <div className="md-weight"><strong>{mediaBytes(entry.size)}</strong><span>{entry.note}</span></div>
        <div className="md-ver-actions">
          {disposition(index)}
          {kept ? <span className="md-mark-keep"><ShieldCheck size={15} />保留</span> :
            <button className="md-switch-keep" disabled={busy} aria-label={'设为保留 ' + tag}
              onClick={() => setKeeper(index)}>设为保留</button>}
        </div>
      </div>;
    })}
  </div>;

  const actions = <footer className="md-actions">
    <button data-action="ignore" className="md-plain" disabled={busy}
      onClick={() => onReview('ignore', choice)}>忽略此组</button>
    <div className="md-action-buttons">
      {total > 0 && <span className="md-picked">已选 <b>{mediaBytes(total)}</b></span>}
      <ConsoleButton data-action="keep" disabled={busy} onClick={() => onReview('keep', choice)}>全部保留</ConsoleButton>
      <ConsoleButton data-action="add" variant="primary" disabled={busy || !allowed}
        onClick={() => allowed && onReview('plan', choice)}>
        加入计划{selected.size > 0 && ' · ' + selected.size + (live ? ' 对' : ' 项')}
      </ConsoleButton>
    </div>
  </footer>;

  if (paired) return <div className="pair-review" data-video={video || motion}>
    <PairReview group={group} pair={pair} motion={motion} matches={matches} onChange={compare} />
    {rows}
    <div className="pair-advice" role="status"><ShieldCheck size={15} /><span>{advice()}</span></div>
    {actions}
  </div>;

  return <>
    {video || motion ? <VideoPreview group={group} focus={focus} setFocus={setFocus} /> :
      <PhotoPreview group={group} focus={focus} />}
    {rows}
    <div className="md-explain">
      <div><GalleryHorizontalEnd size={16} />
        <span>{comparisonEvidence(group, focus)}</span></div>
      <div><ShieldCheck size={16} /><span>{switched ? advice() : group.recommendation}</span></div>
    </div>
    {actions}
  </>;
}
