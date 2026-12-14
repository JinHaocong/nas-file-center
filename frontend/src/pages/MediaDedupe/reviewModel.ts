import type { Decision, Destination, Entry, Group, Review, Selection } from '../../api/mediaDedupe';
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

export function initialChoice(group: Group): Choice {
  const keep = group.versions.find(item => item.id === group.recommended_id) ?? group.versions[0];
  const preselect = group.level === 'exact' || group.level === 'high';
  return {
    keep_id: keep?.id ?? '',
    selected_ids: preselect ? group.versions.filter(item => !item.protected && item !== keep).map(item => item.id) : [],
  };
}

export function chooseKeeper(group: Group, choice: Choice, entry: Entry): Choice {
  const selected = new Set(choice.selected_ids);
  const old = group.versions.find(item => item.id === choice.keep_id);
  if (selected.delete(entry.id) && old && !old.protected) selected.add(old.id);
  return { keep_id: entry.id, selected_ids: [...selected] };
}

/** Validate the ID set, never a visible row index. A Live Photo is selected by its pair ID. */
export function validChoice(group: Group, choice: Choice): boolean {
  const selected = new Set(choice.selected_ids);
  const entries = group.versions.filter(entry => selected.has(entry.id));
  return group.versions.some(entry => entry.id === choice.keep_id) &&
    (group.kind !== 'live' || group.versions.every(entry => Boolean(entry.motion_name))) &&
    selected.size > 0 && selected.size === choice.selected_ids.length && selected.size === entries.length &&
    entries.every(entry => entry.id !== choice.keep_id && entry.protected === false);
}

export function planSummary(selection: Selection) {
  const rows = selection.items.flatMap(group => {
    const choice = group.decision;
    if (choice?.type !== 'plan' || !validChoice(group, choice)) return [];
    const keep = group.versions.find(entry => entry.id === choice.keep_id)!;
    return group.versions.filter(entry => choice.selected_ids.includes(entry.id)).map(entry => ({ group, entry, keep }));
  });
  const count = rows.reduce((sum, row) => sum + (row.group.kind === 'live' ? 2 : 1), 0);
  const bytes = rows.reduce((sum, row) => sum + row.entry.size, 0);
  const valid = new Set(rows.map(row => row.group.id)).size === selection.items.length &&
    count === selection.count && bytes === selection.bytes;
  return { rows, count, bytes, valid };
}
