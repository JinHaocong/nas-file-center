import type { Decision, Destination, Entry, Group, MediaPair, Review, Selection } from '../../api/mediaDedupe';
import { formatBytes } from '../../utils/format';

export const levels = {
  exact: '完全重复',
  high: '高度重复',
  possible: '疑似重复',
  similar: '相似素材',
  upgrade: '新版本更清晰',
};

export const decisions: Record<Decision['type'], string> = {
  plan: '已加入计划', keep: '已保留全部', ignore: '已忽略', done: '已回收',
};

export const destinations: Record<Destination, string> = {
  quarantine: '文件隔离区', zspace: '极空间回收站',
};

export type Choice = Pick<Review, 'keep_id' | 'selected_ids'>;

export function entryLabel(entry: Entry) {
  return entry.name + (entry.motion_name ? ' + ' + entry.motion_name.split('.').pop()?.toUpperCase() : '');
}

export function mediaBytes(bytes: number) {
  const mb = bytes / (1024 * 1024);
  return mb >= .01 && mb < 1 ? mb.toFixed(2) + ' MB' : formatBytes(bytes);
}

/** Give every version a stable visible letter, including groups larger than 26. */
export function letter(index: number): string {
  const suffix = String.fromCharCode(65 + index % 26);
  return index < 26 ? suffix : letter(Math.floor(index / 26) - 1) + suffix;
}

/** Preserve the labels people reviewed even when A has already been recycled. */
export function versionLetter(group: Group, index: number) {
  return group.versions[index].letter || letter(index);
}

type Evidence = Pick<MediaPair, 'level' | 'offset' | 'evidence' | 'audio'> & { visual: number | null };
const identical: Evidence = { level: 'exact', visual: 1, audio: null, offset: 0, evidence: '文件完整 SHA-256 一致。' };
const samePixels: Evidence = { level: 'high', visual: 1, audio: null, offset: 0, evidence: '还原后像素一致，文件字节不同。' };

/** Index only verified pairs. A graph path via a third version cannot authorize a selection. */
export function directMatches(group: Group) {
  const memberIds = new Set(group.versions.map(entry => entry.id));
  const edges = new Map<string, Map<string, MediaPair>>();
  for (const pair of group.pairs ?? []) {
    if (!memberIds.has(pair.left_id) || !memberIds.has(pair.right_id)) continue;
    const row = edges.get(pair.left_id) ?? new Map<string, MediaPair>();
    row.set(pair.right_id, pair);
    edges.set(pair.left_id, row);
  }
  return (left: Entry, right: Entry): Evidence | undefined => {
    if (left.id === right.id || group.level === 'new') return;
    if (!group.pairs) {
      // Older reports only recorded comparisons against the first version.
      if (group.level === 'exact') return identical;
      const first = group.versions[0];
      if (first.id !== left.id && first.id !== right.id) return;
      const other = first.id === left.id ? right : left;
      return {
        level: group.level === 'upgrade' ? 'high' : group.level,
        evidence: other.evidence || group.evidence, visual: other.visual, audio: other.audio,
        offset: left.id === first.id ? other.offset : -other.offset,
      };
    }
    const a = left.match_id ?? left.id;
    const b = right.match_id ?? right.id;
    if (!memberIds.has(a) || !memberIds.has(b)) return;
    if (a === b) return (left.byte_id ?? a) === (right.byte_id ?? b) ? identical : samePixels;
    const forward = edges.get(a)?.get(b);
    if (forward) return forward;
    const reverse = edges.get(b)?.get(a);
    if (reverse) return { ...reverse, offset: -reverse.offset };
  };
}

export function initialChoice(group: Group): Choice {
  const keep = group.versions.find(item => item.id === group.recommended_id) ?? group.versions[0];
  if (group.level !== 'exact' || !keep) return { keep_id: keep?.id ?? '', selected_ids: [] };
  const matches = directMatches(group);
  const selected = group.versions.filter(item => !item.protected && matches(keep, item)?.level === 'exact');
  return { keep_id: keep.id, selected_ids: selected.map(item => item.id) };
}

export function chooseKeeper(group: Group, choice: Choice, entry: Entry): Choice {
  if (group.level !== 'exact') return { keep_id: entry.id, selected_ids: [] };
  const selected = new Set(choice.selected_ids);
  const old = group.versions.find(item => item.id === choice.keep_id);
  if (selected.delete(entry.id) && old && !old.protected) selected.add(old.id);
  const matches = directMatches(group);
  return { keep_id: entry.id, selected_ids: group.versions.filter(item =>
    selected.has(item.id) && !item.protected && matches(entry, item)?.level === 'exact').map(item => item.id) };
}

/** Validate the ID set, never a visible row index. A Live Photo is selected by its pair ID. */
export function validChoice(group: Group, choice: Choice, matches = directMatches(group)): boolean {
  const selected = new Set(choice.selected_ids);
  const entries = group.versions.filter(entry => selected.has(entry.id));
  const keeper = group.versions.find(entry => entry.id === choice.keep_id);
  return Boolean(keeper && entries.every(entry => entry.protected === false && matches(keeper, entry))) &&
    (group.kind !== 'live' || group.versions.every(entry => Boolean(entry.motion_name))) &&
    selected.size > 0 && selected.size === choice.selected_ids.length && selected.size === entries.length;
}

/** A partial decision can leave a direct pair even when neither remaining item is the keeper. */
function retainsPair(group: Group, selected: Set<string>) {
  if (!group.pairs) return false;
  const remaining = group.versions.filter(entry => !selected.has(entry.id));
  const distinct = new Set(remaining.map(entry => entry.match_id ?? entry.id));
  return distinct.size < remaining.length ||
    group.pairs.some(pair => distinct.has(pair.left_id) && distinct.has(pair.right_id));
}

export function planSummary(selection: Selection) {
  let hasRemainingPair = false;
  const rows = selection.items.flatMap(group => {
    const choice = group.decision;
    const matches = directMatches(group);
    if (choice?.type !== 'plan' || !validChoice(group, choice, matches)) return [];
    const keep = group.versions.find(entry => entry.id === choice.keep_id)!;
    const selected = new Set(choice.selected_ids);
    if (retainsPair(group, selected)) hasRemainingPair = true;
    return group.versions.filter(entry => selected.has(entry.id))
      .map(entry => ({ group, entry, keep, pair: matches(keep, entry)! }));
  });
  const count = rows.reduce((sum, row) => sum + (row.group.kind === 'live' ? 2 : 1), 0);
  const bytes = rows.reduce((sum, row) => sum + row.entry.size, 0);
  const valid = new Set(rows.map(row => row.group.id)).size === selection.items.length &&
    count === selection.count && bytes === selection.bytes;
  return { rows, count, bytes, valid, hasRemainingPair };
}
