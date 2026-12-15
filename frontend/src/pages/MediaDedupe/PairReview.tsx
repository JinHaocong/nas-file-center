import { ArrowLeftRight, CheckCheck, Eye } from 'lucide-react';

import type { Group } from '../../api/mediaDedupe';
import { PhotoPreview } from './PhotoPreview';
import { VideoPreview } from './VideoPreview';
import { directMatches, levels, versionLetter } from './reviewModel';

export type Pair = [number, number];
type Matches = ReturnType<typeof directMatches>;

interface PairProps {
  group: Group;
  pair: Pair;
  motion: boolean;
  matches: Matches;
  onChange: (next: Pair) => void;
}

/** Start on a direct comparison even if the first two versions have only a shared neighbour. */
export function firstPair(group: Group, matches: Matches): Pair {
  const right = group.versions.findIndex(entry => matches(group.versions[0], entry));
  return [0, right > 0 ? right : 1];
}

/** Library comparison scans only compare incoming media against the protected original. */
export function missingPairLabel(group: Group) {
  return group.versions.some(entry => entry.protected) ? '未比对' : '未匹配';
}

const trio: Pair[] = [[0, 1], [1, 2], [0, 2]];

/** Two selectors keep the number of controls linear even for very large groups. */
function PairPicker({ group, pair, onChange, matches }: Omit<PairProps, 'motion'>) {
  if (group.versions.length === 3) {
    return <div className="pair-strip" role="group" aria-label="版本间的直接比对">
      {trio.map(([left, right]) => {
        const a = versionLetter(group, left);
        const b = versionLetter(group, right);
        const match = matches(group.versions[left], group.versions[right]);
        return <button key={a + '-' + b} className="pair-item" aria-label={a + ' 对比 ' + b}
          aria-pressed={pair[0] === left && pair[1] === right} data-negative={!match}
          onClick={() => onChange([left, right])}>
          <span>{a}<ArrowLeftRight size={13} />{b}</span>
          <b>{match?.visual == null ? missingPairLabel(group) : (match.visual * 100).toFixed(1) + '%'}</b>
        </button>;
      })}
    </div>;
  }
  return <div className="pair-selectors" role="group" aria-label="版本间的直接比对">
    {pair.map((index, side) => {
      const other = pair[1 - side];
      return <select key={side} value={group.versions[index].id} aria-label={side ? '右侧版本' : '左侧版本'}
        onChange={event => {
          const next = group.versions.findIndex(version => version.id === event.target.value);
          if (next >= 0 && next !== other) onChange(side ? [other, next] : [next, other]);
        }}>
        {group.versions.map((version, i) =>
          <option key={version.id} value={version.id} disabled={i === other}>
            {versionLetter(group, i)} · {version.name}
          </option>)}
      </select>;
    })}
  </div>;
}

function unmatchedEvidence(group: Group, pair: Pair, matches: Matches) {
  if (group.versions.some(entry => entry.protected)) return '已有库模式只与受保护的版本比对。';
  const [a, b] = pair.map(index => group.versions[index]);
  const bridge = group.versions.findIndex(entry => matches(a, entry) && matches(b, entry));
  if (bridge === -1) return '这两个版本没有直接匹配的证据，仅供查看。';
  const media = group.kind === 'image' ? '两张照片' : '两个版本';
  return media + '都与 ' + versionLetter(group, bridge) + ' 相似，但彼此未达到匹配标准。';
}

/** Show the two original labels and the offset from their own comparison, never the group's weakest evidence. */
export function PairReview({ group, pair, motion, matches, onChange }: PairProps) {
  const [left, right] = pair;
  const match = matches(group.versions[left], group.versions[right]);
  const comparison = {
    ...group,
    versions: pair.map((index, side) => ({
      ...group.versions[index], letter: versionLetter(group, index), offset: side ? match?.offset ?? 0 : 0,
    })),
  };
  const pairKey = JSON.stringify(comparison.versions.map(entry => entry.id));
  // The direct score is already in the heading. Keep the evidence specific to this pair.
  const detail = match?.evidence.replace(/，(?:画面)?相似度 [\d.]+%/g, '');
  return <>
    <PairPicker group={group} pair={pair} matches={matches} onChange={onChange} />
    {motion || group.kind === 'video' ? <VideoPreview group={comparison} focus={1} /> :
      <PhotoPreview key={pairKey} group={comparison} focus={1} />}
    <div className="pair-evidence" data-negative={!match} aria-live="polite">
      {match ? <CheckCheck size={16} /> : <Eye size={16} />}
      <span>
        <strong>{versionLetter(group, left)} 和 {versionLetter(group, right)}
          {match?.visual != null && ' · ' + (match.visual * 100).toFixed(1) + '%'}
        </strong>　{match ? detail || levels[match.level] : unmatchedEvidence(group, pair, matches)}
      </span>
    </div>
  </>;
}
