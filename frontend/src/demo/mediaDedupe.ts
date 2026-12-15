import type { Decision, Entry, Group, MediaPair, Plan, Scan, ScanJob, Tab } from '../api/mediaDedupe';
import { directMatches, letter, validChoice } from '../pages/MediaDedupe/reviewModel';
import type { MediaCleanupFeedback, MediaCleanupOptions } from '../types/task';
import { progress, task, timestamp, type DemoTask } from './fixtures';
import coast from './images/coast.jpg';
import woods from './images/woods.jpg';
import city from './images/city.jpg';
import cityA from './images/city-a.mp4';
import cityB from './images/city-b.mp4';
import alpine from './images/alpine.jpg';
import valley from './images/valley.jpg';
import deer from './images/deer.jpg';
import flower from './images/flower.mp4';
import flowerStill from './images/flower.jpg';
import small from './images/garden-b.mp4';
import cropped from './images/garden-c.mp4';
import lake from './images/lake.jpg';

const defaultScan: Scan = {
  mode: 'compare', kind: 'all', incoming: '/data/Download', library: '/data/Else', name: '下载目录与已有图库',
};
const withinScan: Scan = {
  mode: 'within', kind: 'all', incoming: '/data/摄影素材/旅行', library: '', name: '旅行素材内查重',
};
const videos = [flower, small, cropped];
const motions = [cityA, cityB];
type Sample = Pick<Group, 'id' | 'kind' | 'label' | 'level' | 'evidence' | 'recommendation'> & {
  asset: string;
  versions: (Pick<Entry, 'name' | 'folder' | 'size' | 'dimensions' | 'detail' | 'note'> & { offset?: number })[];
};

const examples: Sample[] = [
  {
    id: 'sunset', label: '海岸日落', kind: 'image', level: 'high', asset: coast,
    evidence: '画面相似度 98.6%。下载版经过缩放，右下角多了水印。',
    recommendation: '已有库中的原图分辨率更高，保留了拍摄信息。',
    versions: [
      { name: 'DSC_0172.jpg', folder: '摄影素材/海岸线', size: 8.64, dimensions: '6000 × 3888', detail: 'JPEG', note: '含拍摄信息' },
      { name: '海岸日落_分享版.webp', folder: '旅行选片', size: 1.26, dimensions: '1920 × 1244', detail: 'WebP', note: '含水印' },
    ],
  },
  {
    id: 'flower', label: '花园随拍', kind: 'video', level: 'high', asset: flowerStill,
    evidence: '样片为静音，音轨不参与判断。',
    recommendation: '已有库的版本完整，码率更高。',
    versions: [
      { name: 'IMG_2048.mp4', folder: '摄影素材/花园', size: 1.13, dimensions: '960 × 540', detail: 'H.264 · 1.54 Mbps', note: '5.06 秒', offset: 0 },
      { name: '花园随拍.mp4', folder: '手机导出', size: 0.42, dimensions: '960 × 540', detail: 'H.264 · 403 kbps', note: '5.06 秒', offset: 0 },
      { name: '花园随拍_分享.mp4', folder: '群分享', size: 0.11, dimensions: '640 × 360', detail: 'H.264 · 161 kbps', note: '4.87 秒', offset: 0.1 },
    ],
  },
  {
    id: 'snow', label: '雪山星夜', kind: 'image', level: 'exact', asset: alpine,
    evidence: '两份文件的完整 SHA-256 一致，文件名和位置不同。',
    recommendation: '已有库中有完整副本，可以保留现有归档路径。',
    versions: [
      { name: 'DSC_2051.jpg', folder: '旅行/雪山', size: 6.82, dimensions: '4896 × 3264', detail: 'JPEG', note: '含拍摄信息' },
      { name: '雪山星夜.jpg', folder: '精选照片', size: 6.82, dimensions: '4896 × 3264', detail: 'JPEG', note: '含拍摄信息' },
    ],
  },
  {
    id: 'live', label: '京都街角', kind: 'live', level: 'possible', asset: city,
    evidence: '两张静态照片相似，配对视频时长相差 0.8 秒。照片与视频按一对处理。',
    recommendation: '两段实况可能保留了不同瞬间，建议先保留两对。',
    versions: [
      { name: 'IMG_8204.HEIC', folder: '手机备份/2026-11', size: 7.44, dimensions: '4032 × 3024', detail: 'HEIC + MOV', note: '动态 2.83 秒' },
      { name: '京都街角.HEIC', folder: '手机导出', size: 5.93, dimensions: '4032 × 3024', detail: 'HEIC + MOV', note: '动态 2.03 秒' },
    ],
  },
  {
    id: 'deer', label: '山林连拍', kind: 'image', level: 'similar', asset: deer,
    evidence: '拍摄时间接近，取景范围有差异。已按连拍候选标记。',
    recommendation: '连拍可能记录不同瞬间，建议全部保留。',
    versions: [
      { name: 'DSC_4608.jpg', folder: '摄影素材/山林', size: 7.56, dimensions: '3648 × 5472', detail: 'JPEG', note: '连拍第 1 张' },
      { name: 'DSC_4609.jpg', folder: '山林选片', size: 7.42, dimensions: '3648 × 5472', detail: 'JPEG', note: '连拍第 2 张' },
    ],
  },
  {
    id: 'road', label: '公路尽头', kind: 'image', level: 'upgrade', asset: woods,
    evidence: '下载目录中的照片分辨率更高，画面覆盖更完整。',
    recommendation: '已有库受保护，建议同时保留，稍后再替换图库中的版本。',
    versions: [
      { name: '山谷公路.jpg', folder: '旅行/公路', size: 1.57, dimensions: '1280 × 1920', detail: 'JPEG', note: '缩小版' },
      { name: 'DSC_1008.jpg', folder: '原图导出', size: 10.84, dimensions: '4000 × 6000', detail: 'JPEG', note: '含拍摄信息' },
    ],
  },
  {
    id: 'valley', label: '山谷晨雾', kind: 'image', level: 'new', asset: valley, evidence: '', recommendation: '',
    versions: [{ name: '山谷晨雾.jpg', folder: '摄影素材', size: 4.13, dimensions: '', detail: 'JPEG', note: '' }],
  },
  {
    id: 'lake', label: '湖畔小舟', kind: 'image', level: 'new', asset: lake, evidence: '', recommendation: '',
    versions: [{ name: '湖畔小舟.jpg', folder: '原片包', size: 8.26, dimensions: '', detail: 'JPEG', note: '' }],
  },
];

// The same three exports used to reproduce the previously hidden B/C match.
const coastVersions: Sample = {
  id: 'coast', label: '海岸日落', kind: 'image', level: 'similar', asset: coast,
  evidence: 'A 与 B 的画面相似度为 78.6%。', recommendation: '请逐对核实各版本的取景差异。',
  versions: [
    { name: '海岸日落_裁切.jpg', folder: '海边随拍/导出', size: 67844 / 1048576, dimensions: '756 × 490', detail: 'JPEG', note: '无拍摄信息' },
    { name: 'DSC_0172.jpg', folder: '海边随拍/原片', size: 87080 / 1048576, dimensions: '900 × 583', detail: 'JPEG', note: '无拍摄信息' },
    { name: '海岸日落_调亮.jpg', folder: '海边随拍/分享', size: 63994 / 1048576, dimensions: '684 × 443', detail: 'JPEG', note: '无拍摄信息' },
  ],
};

/** Make genuinely different local media for the regular pixel comparison tool. */
async function variant(url: string, scale: number, effect: 'watermark' | 'crop' | 'small' | 'dark' | 'bright') {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  const width = canvas.width = effect === 'dark' ? 756 : effect === 'bright' ? 684 : image.naturalWidth;
  const height = canvas.height = Math.round(width * image.naturalHeight / image.naturalWidth);
  const ctx = canvas.getContext('2d')!;
  if (effect === 'watermark') ctx.filter = 'saturate(1.06) contrast(1.04) brightness(.966)';
  if (effect === 'small') ctx.filter = 'blur(1.5px)';
  if (effect === 'dark') ctx.filter = 'brightness(.88)';
  if (effect === 'bright') ctx.filter = 'brightness(1.09)';
  ctx.drawImage(image, (1 - scale) * width / 2, (1 - scale) * height / 2, width * scale, height * scale);
  if (effect === 'watermark') {
    ctx.filter = 'none';
    ctx.font = '600 19px sans-serif';
    ctx.letterSpacing = '3px';
    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(255,255,255,.92)';
    ctx.shadowColor = '#2d3834';
    ctx.shadowBlur = 5;
    ctx.fillText('COAST / 26', width * .95, height * .745);
  }
  const jpeg = effect === 'dark' || effect === 'bright';
  return new Promise<string>(resolve => canvas.toBlob(blob => resolve(blob ? URL.createObjectURL(blob) : url),
    jpeg ? 'image/jpeg' : 'image/png', .92));
}

let assets: Promise<Record<string, string>> | undefined;
async function sampleAssets() {
  assets ??= Promise.all([variant(coast, 1, 'watermark'), variant(deer, 1.18, 'crop'),
    variant(city, 1.05, 'crop'), variant(woods, 1, 'small'), variant(coast, 1.075, 'dark'),
    variant(coast, 1.02, 'bright')]).then(([sunset, deer, live, road, dark, bright]) =>
    ({ sunset, deer, live, road, dark, bright }));
  return assets;
}

interface RecordState {
  scan: ScanJob;
  started: number;
  elapsed: number;
  execution: number;
  plan: Plan;
  decisions: Map<string, Decision>;
  /** Snapshot of simulated removals before this scan. Older receipts remain readable. */
  removed: Set<string>;
}

const noPlan: Plan = {
  id: '', status: 'none', count: 0, bytes: 0, destination: null, job_id: null, zspace_available: true, error: null,
};
const records: RecordState[] = [];
const cachedScopes = new Set<string>();
const ignored = new Map<string, Map<string, Decision>>();
const recycled = new Map<string, Set<string>>();

/** Keep demo memory scoped to the same two roots and media selection. */
function scopeKey(config: Scan) {
  return JSON.stringify([config.mode, config.incoming, config.library, config.kind]);
}
let serial = 428n;
function nextId() { return String(serial++); }

function createRecord(config: Scan, ready = false) {
  const scan: ScanJob = {
    ...config, status: ready ? 'completed' : 'running', id: nextId(), created_at: ready ? timestamp : new Date().toISOString(),
    progress: { current: ready ? 1850 : 0, total: 1850, phase: ready ? 'completed' : 'inventory',
      cached: ready ? 1726 : 0, message: ready ? '扫描完成' : '读取媒体信息',
      pair_total: ready ? 5280 : 0, pair_current: ready ? 5280 : 0, pair_cached: ready ? 4816 : 0,
      shared_decodes: ready ? 12 : 0, unpaired: 0, unreadable: 0 },
    skipped: 0, error: null, execution_enabled: true,
  };
  const scope = scopeKey(config);
  if (ready) cachedScopes.add(scope);
  const decisions = new Map(ignored.get(scope));
  records.unshift({ scan, started: Date.now(), elapsed: 0, execution: 0, plan: noPlan, decisions,
    removed: new Set(recycled.get(config.incoming)) });
  return scan;
}

export function resetMediaDedupe() {
  records.length = 0;
  cachedScopes.clear();
  ignored.clear();
  recycled.clear();
  serial = 428n;
  createRecord(withinScan, true);
  createRecord(defaultScan, true);
}
resetMediaDedupe();

/** Time advances only while the simulated worker is running. No polling timers survive a reset. */
function refresh(record: RecordState) {
  const { scan, plan } = record;
  if (scan.status === 'running') {
    const elapsed = Date.now() - record.started + record.elapsed;
    const scope = scopeKey(scan);
    const warm = cachedScopes.has(scope);
    const current = Math.min(1850, Math.round(elapsed / 4800 * 1850));
    const matching = current === 1850;
    const ratio = Math.max(0, Math.min(1, (elapsed - 4800) / 3800));
    const phase = ratio === 1 ? 'completed' : matching ? 'matching' : elapsed < 650 ? 'inventory' : 'fingerprints';
    const message = { completed: '扫描完成', matching: '逐对比对候选素材', inventory: '读取媒体信息', fingerprints: '计算媒体指纹' };
    scan.progress = {
      current, total: 1850, cached: warm ? Math.min(current, 1726) : 0, phase, message: message[phase],
      pair_current: Math.round(ratio * 5280), pair_total: matching ? 5280 : 0, pair_cached: warm ? Math.round(ratio * 4816) : 0,
      unpaired: 0, unreadable: 0, shared_decodes: scan.kind === 'image' ? 0 : Math.floor(current / 150),
    };
    if (phase === 'completed') {
      scan.status = 'completed';
      cachedScopes.add(scope);
    }
  }
  if (plan.status === 'queued' || plan.status === 'running') {
    if (Date.now() - record.execution < 900) plan.status = 'running';
    else {
      plan.status = 'completed';
      const removed = recycled.get(scan.incoming) ?? new Set<string>();
      record.decisions.forEach((decision, id) => {
        if (decision.type !== 'plan') return;
        decision.selected_ids.forEach(key => removed.add(key));
        record.decisions.set(id, { ...decision, type: 'done', destination: plan.destination! });
      });
      recycled.set(scan.incoming, removed);
    }
  }
  return scan;
}

function recordTasks(record: RecordState) {
  const items: DemoTask[] = [];
  const scan = refresh(record);
  const { plan } = record;
  if (plan.job_id && (plan.status === 'completed' || plan.status === 'running' || plan.status === 'queued')) {
    const complete = plan.status === 'completed';
    items.push(task(plan.job_id, 'media-dedupe-execute', plan.status,
      progress(complete ? plan.count : 0, plan.count, complete ? '模拟回收完成' : '正在核验媒体'),
      { scan_id: scan.id, destination: plan.destination }, new Date(record.execution).toISOString()));
  }
  const stats = scan.progress;
  items.push(task(scan.id, 'media-dedupe-scan', scan.status, progress(stats.current, stats.total, stats.message),
    { name: scan.name, incoming: scan.incoming, library: scan.library }, scan.created_at));
  return items;
}

export function mediaTasks() {
  return records.flatMap(recordTasks);
}

/** A demo scan owns its decisions, plan and execution. Keep unrelated fixtures untouched. */
export function cleanupMediaTasks(target: string | string[], options: MediaCleanupOptions = {}) {
  const feedback: MediaCleanupFeedback = { scan_count: 0, job_count: 0, fingerprint_count: 0, skipped_count: 0 };
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    const jobs = recordTasks(record);
    if (!jobs.some(job => typeof target === 'string' ? job.id === target : target.includes(job.status))) continue;
    if (record.plan.status === 'uncertain' || !jobs.every(job =>
      ['completed', 'cancelled', 'failed'].includes(job.status) &&
      (typeof target === 'string' || target.includes(job.status)))) {
      if (typeof target === 'string') {
        return Response.json({ detail: '本次扫描仍有执行中或待核对的任务，请稍后清理。' }, { status: 409 });
      }
      feedback.skipped_count++;
      continue;
    }
    records.splice(index, 1);
    const scope = scopeKey(record.scan);
    const shared = records.some(row => scopeKey(row.scan) === scope);
    if (options.clear_media_cache && !shared && cachedScopes.delete(scope)) {
      feedback.fingerprint_count += record.scan.progress.current;
    }
    if (options.clear_media_ignores && !shared) {
      feedback.ignore_count = (feedback.ignore_count ?? 0) + (ignored.get(scope)?.size ?? 0);
      ignored.delete(scope);
    }
    feedback.scan_count++;
    feedback.job_count += jobs.length;
    if (typeof target === 'string') return Response.json({ id: target, deleted: true, media_cleanup: feedback });
  }
  if (Array.isArray(target)) {
    // Full cleanup can also retire previously retained data whose last report was already removed.
    if (['completed', 'failed', 'cancelled'].every(status => target.includes(status))) {
      const used = new Set(records.map(record => scopeKey(record.scan)));
      if (options.clear_media_cache) {
        for (const scope of cachedScopes) {
          if (!used.has(scope) && cachedScopes.delete(scope)) feedback.fingerprint_count += 1850;
        }
      }
      if (options.clear_media_ignores) {
        for (const [scope, choices] of ignored) {
          if (used.has(scope)) continue;
          feedback.ignore_count = (feedback.ignore_count ?? 0) + choices.size;
          ignored.delete(scope);
        }
      }
    }
    return Response.json({ deleted_count: feedback.job_count, media_cleanup: feedback });
  }
}

/** Measurements from the bundled image exports and garden clips. */
function samplePairs(sample: Sample, candidates: Entry[], compare: boolean): MediaPair[] | undefined {
  const [a, b, c] = candidates;
  if (!c) return;
  if (sample.id === 'coast') return [
    { left_id: a.id, right_id: b.id, visual: .78586, level: 'similar', audio: null, offset: 0,
      evidence: '相似素材。A 的取景更紧，画面偏暗。' },
    { left_id: b.id, right_id: c.id, visual: .85392, level: 'possible', audio: null, offset: 0,
      evidence: '疑似重复。C 的画面更亮，分辨率较低。' },
  ];
  if (sample.id !== 'flower') return;
  const pairs: MediaPair[] = [
    { left_id: a.id, right_id: b.id, visual: .98953, level: 'high', audio: null, offset: 0,
      evidence: '对齐 50 帧，画面高度重复。样片静音，音频未参与判断。' },
    { left_id: a.id, right_id: c.id, visual: .98654, level: 'high', audio: null, offset: .1,
      evidence: '对齐 49 帧，片头相差 0.10 秒。样片静音，音频未参与判断。' },
  ];
  if (!compare) pairs.push({
    left_id: b.id, right_id: c.id, visual: .98875, level: 'high', audio: null, offset: .1,
    evidence: '对齐 49 帧，片头相差 0.10 秒。样片静音，音频未参与判断。',
  });
  return pairs;
}

/** A subset of the demo's three-version samples has at most one direct pair. */
function remainingPair(group: Group, record: RecordState, removed: Set<string>, sameScan: boolean): Group | undefined {
  const versions = group.versions.filter(entry => !removed.has(entry.id));
  if (versions.length !== 2) return;
  const [left, right] = versions;
  const match = directMatches(group)(left, right);
  if (!match || match.visual === null) return;
  const id = group.id + '-remaining';
  const pair = { ...match, left_id: left.id, right_id: right.id, visual: match.visual };
  const previous = group.versions.find(entry => removed.has(entry.id));
  const keeper = group.decision?.keep_id ?? group.recommended_id;
  return {
    ...group, id, level: pair.level, pairs: [pair],
    recommended_id: versions.some(entry => entry.id === keeper) ? keeper : left.id,
    evidence: pair.evidence,
    recommendation: sameScan ? previous?.letter + ' 已回收。其余两个版本在本次扫描中已完成比对，可继续复核。'
      : '请核对两个版本的画面及来源。',
    decision: record.decisions.get(id) ?? null,
    versions: [left, { ...right, visual: pair.visual, offset: pair.offset, evidence: pair.evidence }],
  };
}

function groups(record: RecordState, variants: Record<string, string>): Group[] {
  const { scan } = record;
  const compare = scan.mode === 'compare';
  return examples.filter(sample =>
    (compare || sample.level !== 'new') && (scan.kind === 'all' || (scan.kind === 'video') === (sample.kind === 'video'))
  ).flatMap(example => {
    const sample = !compare && example.id === 'sunset' ? coastVersions : example;
    const { asset, versions, ...data } = sample;
    const video = data.kind === 'video';
    const live = data.kind === 'live';
    const candidates = versions.map((version, index): Entry => {
      const protectedFile = index === 0 && compare && data.level !== 'new';
      const folder = (protectedFile ? scan.library : scan.incoming) + '/' + version.folder;
      const edited = (data.id === 'road' ? index === 0 : index === 1) && variants[data.id];
      const picture = data.id === 'coast' ? [variants.dark, asset, variants.bright][index] : edited || asset;
      return { ...version, letter: letter(index), folder, id: data.id + '-' + index, path: folder + '/' + version.name, protected: protectedFile,
        size: Math.round(version.size * 1024 * 1024), visual: video ? [1, .9999, .9998][index] : null, audio: null,
        preview_url: video ? videos[index] : picture, thumbnail_url: data.id === 'coast' ? picture : asset, offset: version.offset ?? 0,
        duration: video ? [5.06, 5.06, 4.87][index] : live ? [2.83, 2.03][index] : null,
        motion_name: live ? version.name.replace(/\.HEIC$/, '.MOV') : null,
        motion_url: live ? motions[index] : null };
    });
    if (!compare) {
      data.recommendation = data.recommendation.replace('已有库的版本', '版本 A').replace('已有库中的原图', '版本 A')
        .replace('已有库中有完整副本，可以保留现有归档路径。', '两份内容相同，建议保留较早的归档。');
      if (data.id === 'road') {
        data.level = 'possible';
        data.evidence = '版本 B 的分辨率更高，画面覆盖更完整。';
        data.recommendation = '建议保留版本 B。';
      }
    }
    const group = { ...data, versions: candidates, recommended_id: candidates[data.id === 'road' || data.id === 'coast' ? 1 : 0].id,
      decision: record.decisions.get(data.id) ?? null, pairs: samplePairs(sample, candidates, compare) };
    if (candidates.some(entry => !entry.protected && record.removed.has(entry.id))) {
      const surviving = remainingPair(group, record, record.removed, false);
      return surviving ? [surviving] : [];
    }
    if (group.decision?.type !== 'done') return [group];
    const remaining = remainingPair(group, record, new Set(group.decision.selected_ids), true);
    return remaining ? [remaining, group] : [group];
  });
}

function selection(groups: Group[]) {
  const items = groups.filter(group => group.decision?.type === 'plan');
  let count = 0, bytes = 0;
  items.forEach(group => group.versions.forEach(version => {
    if (!group.decision?.selected_ids.includes(version.id)) return;
    count += group.kind === 'live' ? 2 : 1;
    bytes += version.size;
  }));
  return { items, count, bytes };
}

function results(groups: Group[], query: URLSearchParams) {
  const lists: Record<Tab, Group[]> = { check: [], new: [], record: [], later: [] };
  for (const group of groups) {
    const tab = group.level === 'new' ? 'new' : !group.decision ? 'check' :
      group.decision.type === 'ignore' ? 'later' : 'record';
    lists[tab].push(group);
  }
  const kind = query.get('kind'), level = query.get('level');
  const search = (query.get('search') ?? '').toLowerCase();
  const rows = (lists[query.get('tab') as Tab] ?? []).filter(group =>
    (kind === 'all' || group.kind === kind) && (level === 'all' || group.level === level) &&
    [group.label, ...group.versions.map(entry => entry.path)].some(text => text.toLowerCase().includes(search)));
  const page = Math.max(1, parseInt(query.get('page') || '1', 10));
  const page_size = Math.min(100, Math.max(1, parseInt(query.get('page_size') || '50', 10)));
  const { count, bytes } = selection(groups);
  return { items: rows.slice((page - 1) * page_size, page * page_size), total: rows.length, page, page_size,
    counts: { check: lists.check.length, new: lists.new.length, record: lists.record.length, later: lists.later.length },
    plan_count: count, plan_bytes: bytes };
}

const invalid = () => Response.json({ detail: '演示记录已变化，请重新核对。' }, { status: 409 });

function review(record: RecordState, group: Group | undefined, body: Record<string, unknown>) {
  const { type, keep_id, selected_ids } = body;
  if (!group || group.level === 'new' || group.decision?.type === 'done' ||
    !Array.isArray(selected_ids) || typeof keep_id !== 'string' || !group.versions.some(v => v.id === keep_id)) return invalid();
  const scope = scopeKey(record.scan);
  if (type === 'reset') {
    record.decisions.delete(group.id);
    ignored.get(scope)?.delete(group.id);
  } else if (type === 'plan' || type === 'keep' || type === 'ignore') {
    if (type === 'plan' && !validChoice(group, { keep_id, selected_ids })) return invalid();
    const decision: Decision = { type, keep_id, selected_ids };
    record.decisions.set(group.id, decision);
    if (type === 'ignore') {
      const saved = ignored.get(scope) ?? new Map<string, Decision>();
      saved.set(group.id, decision);
      ignored.set(scope, saved);
    }
  } else return invalid();
  record.plan = noPlan;
  return Response.json({ ok: true });
}

/** Handle the real UI's media endpoints strictly inside the public demo transport. */
export async function mediaDedupeRequest(url: URL, init: RequestInit) {
  const [, , , , id, action, param, suffix] = url.pathname.split('/');
  const method = init.method || 'GET';
  const body: Record<string, unknown> = typeof init.body === 'string' ? JSON.parse(init.body) : {};
  if (!id && method === 'GET') return Response.json({ items: records.map(refresh) });
  if (!id && method === 'POST') {
    const { name, mode, kind, incoming, library } = body;
    if (typeof name !== 'string' || typeof incoming !== 'string' || typeof library !== 'string' ||
      (mode !== 'compare' && mode !== 'within') || (kind !== 'image' && kind !== 'video' && kind !== 'all')) return invalid();
    return Response.json(createRecord({ name, mode, kind, incoming, library }));
  }
  const record = records.find(row => row.scan.id === id);
  if (!record) return Response.json({ detail: '找不到演示扫描，请从扫描记录重新选择。' }, { status: 404 });
  const scan = refresh(record);
  if (!action && method === 'GET') return Response.json(scan);
  if (method === 'POST' && ['pause', 'resume', 'cancel'].includes(action)) {
    if (action === 'pause' && scan.status === 'running') {
      record.elapsed += Date.now() - record.started;
      scan.status = 'paused';
    } else if (action === 'resume' && scan.status === 'paused') {
      record.started = Date.now();
      scan.status = 'running';
    } else if (action === 'cancel' && ['running', 'paused'].includes(scan.status)) scan.status = 'cancelled';
    else return invalid();
    return Response.json(scan);
  }
  const plan = record.plan;
  if (action === 'plan' && method === 'GET') return Response.json(plan);
  if (scan.status !== 'completed') return invalid();
  const current = groups(record, await sampleAssets());
  if (action === 'results' && method === 'GET') return Response.json(results(current, url.searchParams));
  if (action === 'selection' && method === 'GET') return Response.json(selection(current));
  if (plan.status === 'queued' || plan.status === 'running') return invalid();
  if (action === 'groups' && suffix === 'decision' && method === 'PUT') {
    return review(record, current.find(group => group.id === param), body);
  }
  if (action !== 'plan' || method !== 'POST') return invalid();
  if (!param) {
    const { count, bytes } = selection(current);
    if (!count) return invalid();
    record.plan = { ...noPlan, id: nextId(), status: 'draft', count, bytes };
  } else if (body.plan_id === plan.id && param === 'freeze' && plan.status === 'draft') {
    plan.status = 'frozen';
  } else if (body.plan_id === plan.id && param === 'recheck' && plan.status === 'frozen') {
    record.plan = { ...plan, id: nextId(), zspace_available: true };
  } else if (body.plan_id === plan.id && param === 'execute' && plan.status === 'frozen' &&
    body.confirm === true && (body.destination === 'zspace' || body.destination === 'quarantine')) {
    record.execution = Date.now();
    record.plan = { ...plan, destination: body.destination, job_id: nextId(), status: 'queued' };
  } else return invalid();
  return Response.json(record.plan);
}
