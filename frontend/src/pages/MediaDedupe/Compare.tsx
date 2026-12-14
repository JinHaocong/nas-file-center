import { useState } from 'react';
import { Check, GalleryHorizontalEnd, LockKeyhole, ShieldCheck } from 'lucide-react';

import { ConsoleButton } from '../../components/ui/ConsoleButton';
import type { Group, Review } from '../../api/mediaDedupe';
import { PhotoPreview } from './PhotoPreview';
import { VideoPreview } from './VideoPreview';
import { chooseKeeper, initialChoice, letter, mediaBytes, validChoice, type Choice } from './reviewModel';

interface CompareProps {
  group: Group;
  previous?: Choice;
  busy: boolean;
  onChange: (choice: Choice) => void;
  onReview: (type: Exclude<Review['type'], 'reset'>, choice: Choice) => void;
}

function comparisonEvidence(group: Group, focus: number) {
  const entry = group.versions[focus];
  if (group.kind !== 'video') return entry.evidence || group.evidence;
  const offset = Math.abs(entry.offset);
  const timing = offset ? '片头相差 ' + offset.toFixed(2) + ' 秒' :
    entry.duration === group.versions[0].duration ? '时长一致' : '起点一致';
  const pair = 'A / ' + letter(focus) + ' ';
  if (entry.evidence) return pair + timing + '。' + entry.evidence;
  const picture = entry.visual === null ? '' : '画面相关系数 ' + entry.visual.toFixed(4) + '，';
  const audio = entry.audio === null ? '' : '音频相似度 ' + (entry.audio * 100).toFixed(1) + '%，';
  return pair + picture + audio + timing + '。' + group.evidence;
}

export function Compare({ group, previous, busy, onChange, onReview }: CompareProps) {
  const video = group.kind === 'video';
  const live = group.kind === 'live';
  const [motion, setMotion] = useState(false);
  const [focus, setFocus] = useState(() => video ? Math.max(1, group.versions.findIndex(v => v.offset !== 0)) : 1);
  const [choice, setChoice] = useState(() => previous ?? initialChoice(group));
  const total = group.versions.reduce((bytes, entry) =>
    bytes + (choice.selected_ids.includes(entry.id) ? entry.size : 0), 0);

  function update(next: Choice) {
    setChoice(next);
    onChange(next);
  }

  function check(id: string) {
    const selected = choice.selected_ids.includes(id) ? choice.selected_ids.filter(key => key !== id)
      : [...choice.selected_ids, id];
    update({ ...choice, selected_ids: selected });
  }

  return <>
    {video || motion ? <VideoPreview group={group} focus={focus} setFocus={setFocus} /> :
      <PhotoPreview group={group} focus={focus} />}
    <div className="md-versions">
      {group.versions.map((entry, index) => {
        const keeper = entry.id === choice.keep_id;
        const selected = choice.selected_ids.includes(entry.id);
        const compareButton = index !== 0 && (video || group.versions.length > 2);
        return <div key={entry.id} className={'md-version' + (keeper ? ' md-kept' : '')}
          data-active={compareButton && index === focus}>
          <div className="md-version-file">
            {compareButton ? <button className="md-letter" title={'对比版本 ' + letter(index)}
              aria-pressed={index === focus} onClick={() => setFocus(index)}>{letter(index)}</button> :
              <span className="md-letter">{letter(index)}</span>}
            <div>
              <strong title={entry.name}>{entry.name}
                {live && entry.motion_name && <button className="md-motion" aria-pressed={motion}
                  aria-label={motion ? '返回静态照片' : '对比配对视频 ' + entry.motion_name}
                  title={motion ? '返回静态照片' : entry.motion_name}
                  onClick={() => { if (index > 0) setFocus(index); setMotion(!motion); }}>
                  {motion ? '返回照片' : '+ ' + entry.motion_name.split('.').pop()?.toUpperCase()}
                </button>}
              </strong>
              <span title={entry.folder}>{entry.folder}</span>
            </div>
          </div>
          <div className="md-attributes"><strong>{entry.dimensions}</strong><span>{entry.detail}</span></div>
          <div className="md-weight"><strong>{mediaBytes(entry.size)}</strong><span>{entry.note}</span></div>
          <div className="md-ver-actions">
            {entry.protected ? <span className="md-protected"><LockKeyhole size={13} />已有库保护</span> :
              <button className={'md-select-action' + (selected ? ' chosen' : '')} role="checkbox"
                aria-checked={selected} aria-label={'选择回收 ' + entry.name}
                onClick={() => check(entry.id)} disabled={busy || keeper}>
                <span className="md-tick">{selected && <Check size={12} />}</span>
                {keeper ? '已选保留' : live ? '整对回收' : '待回收'}
              </button>}
            {keeper ? <span className="md-mark-keep"><ShieldCheck size={15} />保留</span> :
              <button className="md-switch-keep" disabled={busy}
                onClick={() => update(chooseKeeper(group, choice, entry))}>设为保留</button>}
          </div>
        </div>;
      })}
    </div>
    <div className="md-explain">
      <div><GalleryHorizontalEnd size={16} />
        <span>{comparisonEvidence(group, focus)}</span></div>
      <div><ShieldCheck size={16} /><span>{group.recommendation}</span></div>
    </div>
    <footer className="md-actions">
      <button data-action="ignore" className="md-plain" disabled={busy}
        onClick={() => onReview('ignore', choice)}>忽略此组</button>
      <div className="md-action-buttons">
        {total > 0 && <span className="md-picked">已选 <b>{mediaBytes(total)}</b></span>}
        <ConsoleButton data-action="keep" disabled={busy} onClick={() => onReview('keep', choice)}>全部保留</ConsoleButton>
        <ConsoleButton data-action="add" variant="primary" disabled={busy || !validChoice(group, choice)}
          onClick={() => onReview('plan', choice)}>
          加入计划{choice.selected_ids.length > 0 && ' · ' + choice.selected_ids.length + (live ? ' 对' : ' 项')}
        </ConsoleButton>
      </div>
    </footer>
  </>;
}
