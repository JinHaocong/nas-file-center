import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import TestRenderer, { act, type ReactTestRenderer } from 'react-test-renderer';

import { DirectoryPicker } from '../src/components/DirectoryPicker';
import { ConsoleConfirmDialog } from '../src/components/ui/ConsoleConfirmDialog';
import { ConsoleSheet } from '../src/components/ui/ConsoleSheet';
import { ConsoleToastProvider } from '../src/components/ui/ConsoleToast';
import { AuthProvider } from '../src/contexts/AuthContext';
import { DisplayPreferencesProvider } from '../src/contexts/DisplayPreferencesContext';
import { BatchPage } from '../src/pages/Batch';
import { MediaOrganizerPreviewReport } from '../src/pages/Batch/MediaOrganizerBatchReports';
import { OrganizerConflictCompare } from '../src/pages/Batch/OrganizerConflictCompare';
import { PlanDetailPage } from '../src/pages/Plans/PlanDetail';

import type { MediaBatchPreview } from '../src/api/mediaOrganizerBatch';
import type { AlbumPreview } from '../src/api/albumOrganizer';

const selection = '/synthetic/parent';
const previewId = '9007199254740993';
const batchId = '9007199254740994';
const progress = { current: 2, total: 2, message: null };
const readyUnit = {
  unit: selection + '/ready', status: 'ready', reason: null, operation: 'flatten_pure_media',
  totals: { P: 1, V: 0, Other: 0 }, groups: [], conflicts: [], sample_moves: [],
  needed_moves: 1, renamed_count: 1, total_files: 1, total_proposals: 51,
  mapping_id: 'preview-mapping', truncated: true, read_only: true,
};
const blockedUnit = {
  ...readyUnit, unit: selection + '/blocked', status: 'blocked', mapping_id: null,
  conflicts: [{ reason: 'target_path_exists', target: selection + '/blocked/001.jpg' }],
};
const preview = {
  job_id: previewId, selection, status: 'completed' as const, error: null,
  progress, execution_enabled: true, units: [readyUnit, blockedUnit], page: 1, page_size: 25, filtered_total: 2,
  summary: {
    unit_count: 2, ready_count: 1, blocked_count: 1, already_organized_count: 0,
    skipped_count: 0, file_count: 2, needed_moves: 1, renamed_count: 1,
    totals: { P: 2, V: 0, Other: 0 }, total_bytes: 40, wrapper_cleanup_count: 1,
  },
};
const report = {
  job_id: batchId, preview_job_id: previewId, selection, status: 'completed', error: null,
  progress, page: 1, page_size: 25, filtered_total: 2,
  summary: { success_count: 1, skipped_count: 0, conflict_count: 1, failed_count: 0 },
  items: [
    { unit: selection + '/ready', status: 'success' },
    { unit: selection + '/blocked', status: 'conflict', reason: '目标路径已存在', target_path: selection + '/blocked/001.jpg' },
  ],
};

/** Wait for React Query's scheduled result notifications. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

/** Wait for the expected render even when query notifications arrive in a later tick. */
async function waitForRenderedText(view: ReactTestRenderer, text: string) {
  const deadline = Date.now() + 2000;
  while (!JSON.stringify(view.toJSON()).includes(text) && Date.now() < deadline) {
    await act(settle);
  }
  assert.ok(JSON.stringify(view.toJSON()).includes(text), `Expected the rendered page to contain ${text}`);
}

test.beforeEach(() => {
  Object.defineProperty(globalThis, 'document', { configurable: true, value: Object.assign(new EventTarget(), { title: '' }) });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: Object.assign(new EventTarget(), { innerWidth: 1440, setTimeout, clearTimeout }),
  });
});

test.after(() => {
  Reflect.deleteProperty(globalThis, 'document');
  Reflect.deleteProperty(globalThis, 'window');
});

test('mobile media organizer opens a controlled sheet without inserting rows or changing their order', t => {
  const settings = Object.assign(new EventTarget(), {
    innerWidth: 390,
    localStorage: { getItem: () => 'on', setItem: () => {} },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: settings });
  const allUnits = [readyUnit, blockedUnit, ...['third', 'fourth', 'fifth'].map(name =>
    ({ ...readyUnit, unit: selection + '/' + name }))] as MediaBatchPreview['units'];
  const render = (index: number, detailBusy = false) => (
    <DisplayPreferencesProvider>
      <MediaOrganizerPreviewReport preview={{ ...preview, units: allUnits }} selected={allUnits[index]}
        onSelect={() => {}} onDetails={() => {}} action={null} footer={null}
        detailBusy={detailBusy}>{null}</MediaOrganizerPreviewReport>
    </DisplayPreferencesProvider>
  );
  let view!: ReactTestRenderer;
  act(() => { view = TestRenderer.create(render(0)); });
  t.after(() => { act(() => view.unmount()); Reflect.deleteProperty(globalThis, 'window'); });

  const order = () => view.root.findByProps({ 'aria-label': '逐目录整理预览' }).findAllByType('li')
    .map(item => item.findByType('button').props.title.replace(selection + '/', ''));
  assert.deepEqual(order(), ['ready', 'blocked', 'third', 'fourth', 'fifth']);
  assert.equal(view.root.findAllByType(ConsoleSheet).length, 0);
  act(() => view.root.findByProps({ title: readyUnit.unit }).props.onClick());
  assert.equal(view.root.findByType(ConsoleSheet).props.title, '整理详情');
  assert.deepEqual(order(), ['ready', 'blocked', 'third', 'fourth', 'fifth']);
  act(() => view.update(render(0, true)));
  assert.equal(view.root.findByType(ConsoleSheet).props.dismissDisabled, true);
  act(() => view.root.findByType(ConsoleSheet).props.onClose());
  assert.equal(view.root.findByType(ConsoleSheet).props.open, true);
  act(() => view.update(render(0)));
  act(() => view.root.findByType(ConsoleSheet).props.onClose());
  assert.equal(view.root.findByType(ConsoleSheet).props.open, false);
  act(() => view.update(render(4)));
  act(() => view.root.findByProps({ title: allUnits[4].unit }).props.onClick());
  assert.equal(view.root.findByType(ConsoleSheet).props.open, true);
  act(() => { settings.innerWidth = 1200; settings.dispatchEvent(new Event('resize')); });
  assert.deepEqual(order(), ['ready', 'blocked', 'third', 'fourth', 'fifth']);
  assert.equal(view.root.findAllByType(ConsoleSheet).length, 0);
  assert.equal(view.root.findByProps({ id: 'organizer-unit-inspection' }).type, 'section');
});

test('an archive promotion identifies whole child directories in its preview', t => {
  const unit = {
    ...readyUnit, unit: '/synthetic/old/old', operation: 'promote_repeated_archive_children',
    totals: { P: 0, V: 0, Other: 0 }, total_files: 0, total_proposals: 2, needed_moves: 2,
  } as MediaBatchPreview['units'][number];
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<DisplayPreferencesProvider>
      <MediaOrganizerPreviewReport preview={{ ...preview, units: [unit] }} selected={unit}
        onSelect={() => {}} onDetails={() => {}} action={null} footer={null}>{null}</MediaOrganizerPreviewReport>
    </DisplayPreferencesProvider>);
  });
  t.after(() => act(() => view.unmount()));
  const rendered = JSON.stringify(view.toJSON());
  assert.match(rendered, /整体上提 2 个子目录/);
  assert.doesNotMatch(rendered, /0 个文件/);
});

test('an already organized unit shows the live tree and opens a bucket only on demand', async t => {
  const unit = { ...readyUnit, status: 'already_organized' as const, contents_cursor: '9007199254740993',
    mapping_id: null, needed_moves: 0, renamed_count: 0 };
  const bucket = unit.unit + '/P [36 186MiB]';
  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.includes('/entries?')) return Response.json({ ...preview, units: [unit] });
    const request = new URL(url, 'https://synthetic.test');
    requests.push(request);
    const directory = request.searchParams.get('directory');
    return Response.json({ unit: unit.unit, directory, page: 1, page_size: 25, total: 1, read_only: true,
      items: directory === bucket ? [{ type: 'file', path: bucket + '/001.jpg', name: '001.jpg', kind: 'image' }]
        : [{ type: 'directory', path: bucket, name: bucket.split('/').at(-1) }] });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(dispose);
  await waitForRenderedText(view, 'P [36 186MiB]/');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].searchParams.get('cursor'), '9007199254740993');
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /整理前|路径变化示例/);
  const trigger = view.root.findByProps({ 'aria-label': '展开 P [36 186MiB]' });
  await act(async () => { trigger.props.onClick(); await settle(); });
  await waitForRenderedText(view, '001.jpg');
  assert.equal(requests[1].searchParams.get('directory'), bucket);
});

test('the selected directory shows reported path changes and full bucket destinations', t => {
  const destination = `${readyUnit.unit}/P [3 60B]`;
  const moves = ['cover', 'beach', 'forest', 'park', 'already'].map((name, index) => ({
    source: `${readyUnit.unit}/incoming/${name}.jpg`,
    target: index === 4 ? `${readyUnit.unit}/incoming/${name}.jpg` : `${destination}/00${index + 1}.jpg`,
    kind: 'P' as const, bytes: 20,
  }));
  const unit = { ...readyUnit, status: 'ready' as const, sample_moves: [moves[4], ...moves.slice(0, 4)],
    wrapper_cleanup_count: 1, wrapper_cleanup_paths: [`${readyUnit.unit}/incoming`],
    preserved_directory_paths: [`${readyUnit.unit}/分册/01`, `${readyUnit.unit}/分册/02`],
    groups: [{ name: 'P [3 60B]', destination, count: 3, bytes: 60 }] };
  let view!: ReactTestRenderer;
  act(() => {
    view = TestRenderer.create(<DisplayPreferencesProvider>
      <MediaOrganizerPreviewReport preview={{ ...preview, units: [unit] }} selected={unit}
        onSelect={() => {}} onDetails={() => {}} action={null} footer={null}>{null}</MediaOrganizerPreviewReport>
    </DisplayPreferencesProvider>);
  });
  t.after(() => act(() => view.unmount()));
  const paths = view.root.findAllByType('code').map(node => node.props.title);
  for (const move of moves.slice(0, 3)) {
    assert.ok(paths.includes(move.source));
    assert.ok(paths.includes(move.target));
  }
  assert.ok(paths.includes(destination));
  assert.ok(!paths.includes(moves[3].source));
  assert.ok(!paths.includes(moves[4].source));
  assert.match(JSON.stringify(view.toJSON()), /查看完整映射/);
  assert.ok(view.root.findByProps({ 'aria-label': '目录结构变化' }));
  assert.match(JSON.stringify(view.toJSON()), /预计清理/);
  const before = view.root.findByProps({ 'aria-label': '整理前目录树' });
  const after = view.root.findByProps({ 'aria-label': '整理后目录树' });
  for (const tree of [before, after]) {
    assert.ok(tree.findByProps({ title: readyUnit.unit }));
    for (const path of unit.preserved_directory_paths) assert.ok(tree.findByProps({ title: path }));
  }
  assert.match(JSON.stringify(view.toJSON()), /分册边界保留/);
  const pathText = () => view.root.findAllByType('code')
    .find(node => node.props.title === moves[0].source)?.children.join('');
  assert.equal(pathText(), 'incoming/cover.jpg');
  const disclosure = view.root.findByProps({ 'aria-expanded': false, 'aria-label': '展开公共路径' });
  act(() => disclosure.props.onClick());
  assert.equal(pathText(), moves[0].source);
});

/** Render a real route with a fresh query client. */
async function openBatch(location: string, page = <BatchPage />,
  createNodeMock?: (element: React.ReactElement) => unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let view!: ReactTestRenderer;
  await act(async () => {
    view = TestRenderer.create(<MemoryRouter initialEntries={[location]}>
      <QueryClientProvider client={client}>
        <ConsoleToastProvider>{page}</ConsoleToastProvider>
      </QueryClientProvider>
    </MemoryRouter>, { createNodeMock });
    await settle();
  });
  return { view, client, dispose: () => { view.unmount(); client.clear(); } };
}

test('album confirmation binds only selected months to the exact preview ID and requires a rescan on conflict', async t => {
  const root = '/data/My Phone';
  const inbox = root + '/最近项目';
  const months = ['2026-12', '2026-11'].map(month => ({
    month, photos: 1, videos: 0, live_pairs: 0, other: 0, file_count: 1, review_count: 0,
    buckets: [],
  }));
  const album: AlbumPreview = {
    job_id: previewId, status: 'completed', root, inbox, error: null, progress,
    execution_enabled: true, batch_job_id: null, months, issues: [],
    summary: { scanned_files: 2, ready_files: 2, live_pairs: 0, review_files: 0 },
  };
  const submissions: Array<{ url: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url === '/api/auth/me') return Response.json({ id: '1', username: 'demo', role: 'admin' });
    if (url.startsWith('/api/filesystem/path-formats?')) {
      return Response.json({ container_path: root, nas_path: 'SATA/My Phone' });
    }
    if (options.method === 'POST') {
      submissions.push({ url, body: JSON.parse(String(options.body)) });
      return Response.json({ detail: '相册目录已变化' }, { status: 409 });
    }
    return Response.json(album);
  });
  const { view, dispose } = await openBatch(
    '/batch?operation=media-organize&mode=album&album_preview=' + previewId,
    <AuthProvider><BatchPage /></AuthProvider>,
  );
  t.after(() => act(dispose));
  await waitForRenderedText(view, '按月归档明细');
  await waitForRenderedText(view, 'SATA/My Phone/最近项目');
  const unchecked = () => view.root.findByProps({ 'aria-label': '选择 2026-11' });
  act(() => unchecked().props.onChange());
  assert.equal(unchecked().props.checked, false);
  const action = () => view.root.findAllByType('button').find(node =>
    node.findAllByType('span').some(span => span.children.join('') === '整理所选月份'))!;
  act(() => action().props.onClick());
  const dialog = view.root.findByType(ConsoleConfirmDialog);
  assert.equal(dialog.props.open, true);
  assert.match(JSON.stringify(TestRenderer.create(dialog.props.description).toJSON()), /SATA\/My Phone\/最近项目/);
  assert.match(JSON.stringify(TestRenderer.create(dialog.props.description).toJSON()), /2026-12/);
  assert.doesNotMatch(JSON.stringify(TestRenderer.create(dialog.props.description).toJSON()), /2026-11/);
  await act(async () => {
    dialog.props.onConfirm();
    dialog.props.onConfirm();
    await settle();
  });
  assert.deepEqual(submissions, [{
    url: '/api/media-organizer/albums/previews/' + previewId + '/execute',
    body: { months: ['2026-12'] },
  }]);
  await waitForRenderedText(view, '请重新扫描后再确认');
  assert.equal(dialog.props.open, false);
  assert.equal(action().props.disabled, true);
});

for (const legacy of [false, true]) test(`bucket decisions use the recorded limits and full origin counts (legacy=${legacy})`, async t => {
  const camera = readyUnit.unit + '/相机原图', phone = readyUnit.unit + '/手机补拍';
  const p = readyUnit.unit + '/P [200 760MiB]', p1 = readyUnit.unit + '/P_1 [60 212MiB]';
  const clips = readyUnit.unit + '/视频素材', video = readyUnit.unit + '/V [4 640MiB]';
  const unit = { ...readyUnit, status: 'ready' as const, mapping_cursor: '9007199254740995',
    sample_moves: [{ source: camera + '/cover.jpg', target: p + '/001.jpg', kind: 'P' as const, bytes: 15 }],
    totals: { P: 260, V: 4, Other: 0 }, operation: 'sort_mixed_media',
    ...(legacy ? {} : { bucket_rule: { mode: 'type_and_capacity' as const, limits: { P: 200, V: 123 } } }),
    groups: [{ name: 'P [200 760MiB]', kind: 'P' as const, destination: p, count: 200, bytes: 1024 },
      { name: 'P_1 [60 212MiB]', kind: 'P' as const, destination: p1, count: 60, bytes: 2048 },
      { name: 'V [4 640MiB]', kind: 'V' as const, destination: video, count: 4, bytes: 4096 }] };
  const requests: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(new URL(url, 'https://synthetic.test'));
    return Response.json({ unit: unit.unit, too_many_relations: false, relations: [
      { source: camera, target: p, counts: { P: 200 } }, { source: camera, target: p1, counts: { P: 36 } },
      { source: phone, target: p1, counts: { P: 24 } }, { source: clips, target: video, counts: { V: 4 } },
    ] });
  });
  const { view, client } = await openBatch('/batch', <MediaOrganizerPreviewReport
    preview={{ ...preview, units: [unit] }} selected={unit} onSelect={() => {}} onDetails={() => {}}
    action={null} footer={null}>{null}</MediaOrganizerPreviewReport>);
  t.after(() => { act(() => view.unmount()); client.clear(); });
  await waitForRenderedText(view, '236 张');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, `/api/media-organizer/previews/${previewId}/directory-flows`);
  assert.equal(requests[0].searchParams.get('cursor'), '9007199254740995');
  assert.equal(requests[0].searchParams.get('unit'), unit.unit);
  const nodes = () => view.root.findAllByType('button').filter(node => node.props['data-flow-path']);
  assert.deepEqual(nodes().filter(n => n.props['data-linked']).map(n => n.props['data-flow-path']), [p, p1]);
  act(() => nodes().find(n => n.props['data-flow-path'] === p1)!.props.onClick());
  assert.deepEqual(nodes().filter(n => n.props['data-linked']).map(n => n.props['data-flow-path']), [camera, phone]);
  assert.match(JSON.stringify(view.toJSON()), /相机原图 36 张/);
  assert.match(JSON.stringify(view.toJSON()), /手机补拍 24 张/);
  const reason = () => view.root.findByProps({ 'aria-label': '目标桶说明' });
  const explanation = () => reason().findAllByType('dd')[0].children.map(child =>
    typeof child === 'string' ? child : child.children.join('')).join('');
  if (legacy) {
    assert.match(explanation(), /60 张/);
    assert.doesNotMatch(explanation(), /上限|余下/);
    assert.match(JSON.stringify(view.toJSON()), /可核对的数量/);
  } else {
    assert.match(explanation(), /260 张.*200 张.*60 张/);
    act(() => nodes().find(n => n.props['data-flow-path'] === video)!.props.onClick());
    assert.match(explanation(), /260 张图片.*4 个视频.*按类型.*123 个/);
  }
  assert.equal(requests.length, 1);
});

test('scan panel shows the active stage and cumulative work as the preview updates', async t => {
  const pending = { ...preview, units: [], summary: null, filtered_total: 0 };
  let response = Response.json({ ...pending, status: 'queued', progress: { current: 0, total: 0, message: '等待扫描' } });
  t.mock.method(globalThis, 'fetch', async () => response.clone());
  const { view, client, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '等待扫描');

  response = Response.json({
    ...pending, status: 'running', started_at: new Date().toISOString(), heartbeat_at: '2026-11-30T07:13:00Z',
    progress: { current: 34, total: 0, message: '等待扫描' },
    scan_progress: {
      phase: 'luolcy', directory: selection + '/author/package', directories_scanned: 47, files_count: 128,
      ready_count: 28, blocked_count: 2, needs_assignment_count: 4, already_organized_count: 0, recycle_count: 0,
    },
  });
  await act(async () => { await client.refetchQueries({ queryKey: ['mediaOrganizerPreview'] }); });
  await waitForRenderedText(view, '扫描 Luolcy 目录');
  const output = JSON.stringify(view.toJSON());
  assert.doesNotMatch(output, /等待扫描|扫描附带文件|进度未知|ETA/);
  assert.equal(view.root.findByProps({ title: selection + '/author/package' }).children.join(''), 'author/package');
  assert.deepEqual(view.root.findAllByType('dd').map(node => node.children.join('')), ['34', '128', '28', '2', '4']);
  assert.match(output, /本阶段已访问目录 47/);
  assert.match(output, /已用时/);
  assert.match(output, /最近更新/);
});

test('scan panel reports scanned units for running previews without detailed scan progress', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ...preview, status: 'running', units: [], summary: null, filtered_total: 0,
    progress: { current: 3750, total: 0, message: '等待扫描' },
  }));
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '正在扫描目录');
  const output = JSON.stringify(view.toJSON());
  assert.match(output, /已扫描单元/);
  assert.match(output, /3,750/);
  assert.doesNotMatch(output, /等待扫描|进度未知|ETA|已用时/);
});

test('a live scan folds into a receipt in place, then opens its actionable previews', async t => {
  let done = false;
  const visited: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    visited.push(url);
    const summary = { ...preview.summary, ready_count: 4, recycle_count: 1, blocked_count: 2, unit_count: 6 };
    return Response.json(done ? { ...preview, summary } : { ...preview, units: [], summary: null, status: 'running' });
  });
  const { view, client, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '正在扫描目录');
  const scan = view.root.findByProps({ 'aria-label': '目录扫描进度' });
  done = true;
  await act(async () => { await client.refetchQueries({ queryKey: ['mediaOrganizerPreview'] }); });
  await waitForRenderedText(view, '扫描完成');
  assert.ok(view.root.findByProps({ 'aria-label': '目录扫描进度' }) === scan, 'the scan header stays mounted');
  const receipt = scan.findByProps({ 'aria-label': '扫描结果摘要' });
  for (const text of ['3 个待整理', '2 个冲突', '1 个待回收']) {
    assert.ok(receipt.findAll(node => node.children.includes(text)).length, text);
  }
  assert.equal(view.root.findByProps({ 'data-preview-filter': 'ready' }).props['aria-pressed'], true);
  assert.ok(visited.some(url => url.includes('status_filter=ready')));
  assert.equal(view.root.findAllByType('aside').filter(node => node.props['aria-label'] === '整理详情').length, 0);
});

test('only a completed preview can show the completed scan receipt', async t => {
  let response = { ...preview, summary: null, units: [], status: 'failed', error: '挂载目录无法读取' } as MediaBatchPreview;
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  const { view, client, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '挂载目录无法读取');
  assert.equal(view.root.findAllByProps({ 'aria-label': '扫描结果摘要' }).length, 0);
  response = { ...preview, units: [], filtered_total: 0, error: null, summary: {
    ...preview.summary, ready_count: 0, blocked_count: 0, unit_count: 0, file_count: 0,
  } };
  await act(async () => { await client.refetchQueries({ queryKey: ['mediaOrganizerPreview'] }); });
  await waitForRenderedText(view, '未发现整理单元');
  assert.equal(view.root.findAllByProps({ 'aria-label': '扫描结果摘要' }).length, 1);
  assert.equal(view.root.findAllByProps({ 'aria-label': '确认整理全部' }).length, 0);
});

test('switching previews drops the watched scan and its initial conflict filter', async t => {
  const second = '9007199254740998';
  let done = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes(`/previews/${second}?`)) return Response.json({ ...preview, job_id: second });
    return Response.json(done ? { ...preview, summary: { ...preview.summary, ready_count: 0, blocked_count: 2 } }
      : { ...preview, units: [], summary: null, status: 'running' });
  });
  const next = `/batch?operation=media-organize&preview=${second}`;
  const { view, client, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`,
    <><Link to={next}>打开另一预览</Link><BatchPage /></>);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '正在扫描目录');
  done = true;
  await act(async () => { await client.refetchQueries({ queryKey: ['mediaOrganizerPreview'] }); });
  await waitForRenderedText(view, '2 个冲突');
  assert.equal(view.root.findByProps({ 'data-preview-filter': 'blocked' }).props['aria-pressed'], true);
  const link = view.root.findByProps({ href: next });
  await act(async () => {
    link.props.onClick({ button: 0, preventDefault() {} });
    await settle();
  });
  await waitForRenderedText(view, '1 个冲突');
  assert.equal(view.root.findByProps({ 'data-preview-filter': 'all' }).props['aria-pressed'], true);
});

test('a scan keeps its last known stage and counters across a failed connection', async t => {
  let current = 6002;
  let disconnected = false;
  t.mock.method(globalThis, 'fetch', async () => {
    if (disconnected) throw new TypeError('network unavailable');
    return Response.json({
      ...preview, status: 'running', progress: { current, total: 0 },
      scan_progress: { phase: 'luolcy', directory: selection + '/Luolcy/摄影',
        directories_scanned: 484, files_count: 209106, ready_count: 0, blocked_count: 0,
        needs_assignment_count: 0, already_organized_count: 0, recycle_count: 0 },
    });
  });
  const { view, client, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '6,002');
  disconnected = true;
  await act(async () => { await client.refetchQueries({ queryKey: ['mediaOrganizerPreview'] }); });
  await waitForRenderedText(view, '正在重新连接');
  assert.ok(JSON.stringify(view.toJSON()).includes('扫描 Luolcy 目录'));
  assert.ok(JSON.stringify(view.toJSON()).includes('6,002'));
  assert.equal(view.root.findByProps({ title: selection + '/Luolcy/摄影' }).children.join(''), 'Luolcy/摄影');
  disconnected = false;
  current = 6148;
  await act(async () => { await client.refetchQueries({ queryKey: ['mediaOrganizerPreview'] }); });
  await waitForRenderedText(view, '连接已恢复');
  assert.match(JSON.stringify(view.toJSON()), /6,148/);
});

test('one selected directory previews automatically and repeated confirmation starts only one batch', async t => {
  const requests: Array<{ url: string; body: unknown }> = [];
  let finishBatch!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method === 'POST') {
      requests.push({ url, body: JSON.parse(String(options.body)) });
      if (url.endsWith('/batches')) return new Promise<Response>(resolve => { finishBatch = resolve; });
      return Response.json({ job_id: previewId, status: 'queued' });
    }
    if (url.includes('/batches/')) return Response.json(report);
    return Response.json({ ...preview, summary: { ...preview.summary,
      ready_count: 2, recycle_count: 1, needs_assignment_count: 1 } });
  });
  const { view, dispose } = await openBatch('/batch?operation=media-organize');
  t.after(dispose);
  await act(async () => {
    view.root.findByType(DirectoryPicker).props.onChange(selection);
  });
  assert.deepEqual(requests, [{
    url: '/api/media-organizer/previews', body: { selection, batch_flow: true },
  }], 'selecting a directory must immediately submit a recursive preview');
  await waitForRenderedText(view, '逐目录整理预览');
  act(() => view.root.findByProps({ type: 'button', title: blockedUnit.unit }).props.onClick());
  await waitForRenderedText(view, '目标路径已存在');
  assert.match(JSON.stringify(view.toJSON()), /blocked\/001.jpg/);
  const confirm = view.root.findAllByType('button').find(button =>
    button.findAllByType('span').some(span => span.children.join('') === '确认整理与回收'));
  assert.ok(confirm && !confirm.props.disabled, 'a conflicting neighbor must not block ready work');
  act(() => confirm.props.onClick());
  assert.equal(requests.length, 1, 'opening the confirmation must not submit changes');
  const dialog = view.root.findByType(ConsoleConfirmDialog);
  assert.equal(dialog.props.open, true);
  const confirmationText = JSON.stringify(TestRenderer.create(dialog.props.description).toJSON());
  for (const expected of [selection, '待整理目录', '冲突目录', '待确认归属', '附带文件回收']) {
    assert.ok(confirmationText.includes(expected), `confirmation must include ${expected}`);
  }
  await act(async () => {
    dialog.props.onConfirm();
    dialog.props.onConfirm();
    await settle();
  });
  assert.equal(dialog.props.confirmText, '正在提交');
  assert.deepEqual(requests.slice(1), [{
    url: `/api/media-organizer/previews/${previewId}/batches`, body: {},
  }]);
  await act(async () => {
    finishBatch(Response.json({ job_id: batchId, status: 'queued' }));
  });
  assert.equal(dialog.props.open, true);
  assert.equal(dialog.props.confirmText, '已入队');
  assert.equal(dialog.props.disabled, true);
  assert.match(JSON.stringify(view.toJSON()), /逐目录整理预览/);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /执行结果/);
  act(() => dialog.props.onOpenChange(false));
  assert.equal(dialog.props.open, false);
  await waitForRenderedText(view, '整理结果');
  await waitForRenderedText(view, '目标路径已存在');
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /EXECUTE_MEDIA_ORGANIZER|RECOVER_MEDIA_ORGANIZER|维护窗口/);
});

test('a rejected batch submission keeps the same confirmation and can be retried', async t => {
  const submissions: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method !== 'POST') return Response.json(url.includes('/batches/') ? report : preview);
    submissions.push(url);
    return submissions.length === 1
      ? Response.json({ detail: '服务暂时无法提交' }, { status: 503 })
      : Response.json({ job_id: batchId, status: 'queued' });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '确认整理全部');
  act(() => view.root.findByProps({ 'aria-label': '确认整理全部', type: 'button' }).props.onClick());
  const dialog = view.root.findByType(ConsoleConfirmDialog);
  await act(async () => { dialog.props.onConfirm(); await settle(); });
  assert.equal(dialog.props.open, true);
  assert.equal(dialog.props.confirmText, '重试提交');
  const details = TestRenderer.create(dialog.props.description);
  assert.equal(details.root.findByType('code').children.join(''), selection);
  details.unmount();
  await act(async () => { dialog.props.onConfirm(); await settle(); });
  assert.equal(dialog.props.confirmText, '已入队');
  assert.deepEqual(submissions, Array(2).fill(`/api/media-organizer/previews/${previewId}/batches`));
});

test('a directory shortcut prefills its exact path and only starts a job after clicking preview', async t => {
  const path = '/synthetic/照片 & 旅行 ';
  const requests: Array<{ url: string; method?: string; body?: BodyInit | null }> = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push({ url, method: options.method, body: options.body });
    return Response.json(options.method === 'POST' ? { job_id: previewId } : { ...preview, selection: path });
  });
  function Location() {
    return <output>{useLocation().search}</output>;
  }
  const { view, dispose } = await openBatch('/batch?operation=media-organize&directory=' + encodeURIComponent(path),
    <><BatchPage /><Location /></>);
  t.after(dispose);
  assert.equal(view.root.findByProps({ 'aria-label': '目录路径' }).props.value, path);
  assert.equal(requests.length, 0);
  const button = view.root.findAllByType('button').find(item =>
    item.findAllByType('span').some(span => span.children.join('') === '预览'));
  assert.ok(button);
  await act(async () => { button.props.onClick(); await settle(); });
  assert.equal(requests.filter(item => item.method === 'POST').length, 1);
  assert.deepEqual(JSON.parse(String(requests[0].body)), { selection: path, batch_flow: true });
  const params = new URLSearchParams(view.root.findByType('output').children.join(''));
  assert.equal(params.get('preview'), previewId);
  assert.equal(params.has('directory'), false);
});

test('opening the batch result URL preserves the exact string job ID and loads the existing report', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.method, 'GET');
    requests.push(url);
    if (url.includes('/batches/')) return Response.json(report);
    return Response.json(preview);
  });
  const { view, dispose } = await openBatch(`/batch?operation=media_package-organize&batch=${batchId}&directory=%2Fother`);
  t.after(dispose);
  assert.ok(requests.some(url => url.startsWith(`/api/media-organizer/batches/${batchId}?`)));
  assert.equal(requests.some(url => url.includes('/previews/')), false);
  const back = view.root.findAllByType('button').find(node =>
    node.findAllByType('span').some(span => span.children.join('') === '返回预览'))!;
  await act(async () => { back.props.onClick(); await settle(); });
  await waitForRenderedText(view, '整理预览');
  assert.equal(view.root.findByType(DirectoryPicker).props.value, selection);
  const openResult = view.root.findAllByType('button').find(node =>
    node.findAllByType('span').some(span => span.children.join('') === '查看整理结果'))!;
  await act(async () => { openResult.props.onClick(); await settle(); });
  await waitForRenderedText(view, '全部结果');
});

test('switching to conflicts selects the first row and displays the full recorded target', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.includes('/batches/')) return Response.json(preview);
    requests.push(url);
    return Response.json(url.includes('status_filter=conflict')
      ? { ...report, items: [report.items[1]], filtered_total: 1 } : report);
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}`);
  t.after(dispose);
  const button = view.root.findAllByType('button').find(node => node.props['data-outcome'] === 'conflict')!;
  await act(async () => { button.props.onClick({ currentTarget: { focus() {} } }); await settle(); });
  assert.ok(requests.includes(`/api/media-organizer/batches/${batchId}?page=1&page_size=25&status_filter=conflict`));
  await waitForRenderedText(view, '本次拟移入');
  const detail = view.root.findByProps({ 'aria-label': '冲突详情' });
  assert.ok(detail.findAllByType('code').some(code => code.props.title === blockedUnit.unit + '/001.jpg'));
  assert.equal(view.root.findByProps({ 'data-result-unit': blockedUnit.unit }).props['aria-expanded'], true);
});

test('a conflict compares the actual files and rechecks only its recorded unit in place', async t => {
  const writes: { url: string; body: string }[] = [];
  const detail = {
    unit: blockedUnit.unit, target_directory: blockedUnit.unit, target_path: blockedUnit.unit + '/001.jpg',
    source: { name: 'original.jpg', path: blockedUnit.unit + '/original.jpg', type: 'file', kind: 'image', bytes: 600 },
    target: { name: '001.jpg', path: blockedUnit.unit + '/001.jpg', type: 'file', kind: 'image', bytes: 900 },
    position: 1, total: 1, previous_unit: null, next_unit: null, can_recheck: true, read_only: true,
  };
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method === 'POST') {
      writes.push({ url, body: String(options.body) });
      return Response.json({ ...detail, status: 'ready', reason: null, target: null });
    }
    if (url.includes('/conflict?')) return Response.json(detail);
    return Response.json(url.includes('/batches/') ? report : preview);
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}`);
  t.after(dispose);
  const row = view.root.findByProps({ 'data-result-unit': blockedUnit.unit });
  await act(async () => { row.props.onClick({ currentTarget: { focus() {} } }); await settle(); });
  await waitForRenderedText(view, '拟移动的文件');
  assert.ok(view.root.findAllByType('a').some(link => link.props.href?.includes(encodeURIComponent(blockedUnit.unit))));
  assert.ok(view.root.findAllByType('button').some(button => button.props['aria-label'] === '放大对照 original.jpg'));
  assert.ok(view.root.findAllByType('button').some(button => button.props['aria-label'] === '放大对照 001.jpg'));
  const recheck = view.root.findAllByType('button').find(node =>
    node.findAllByType('span').some(span => span.children.join('') === '复查这处'))!;
  await act(async () => { recheck.props.onClick(); await settle(); });
  await waitForRenderedText(view, '复查通过');
  assert.equal(view.root.findAllByType('button').some(button => button.props['aria-label'] === '放大对照 original.jpg'), false);
  assert.equal(row.props['aria-expanded'], true);
  assert.deepEqual(writes, [{ url: `/api/media-organizer/batches/${batchId}/conflict/recheck`, body: JSON.stringify({ unit: blockedUnit.unit }) }]);
});

test('locating an off-page conflict requests its first filtered page and can restore all results', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.method, 'GET');
    if (!url.includes('/batches/')) return Response.json(preview);
    requests.push(url);
    const query = new URL(url, 'http://synthetic.local').searchParams;
    return Response.json(query.get('status_filter') === 'conflict'
      ? { ...report, filtered_total: 1, items: [report.items[1]] }
      : { ...report, items: [report.items[0], { unit: selection + '/another', status: 'success' }] });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}`);
  t.after(dispose);
  const button = (name: string) => view.root.findAllByType('button').find(node => node.children.join('') === name)!;
  const conflict = view.root.findAllByType('button').find(node => node.props['data-outcome'] === 'conflict')!;
  await act(async () => { conflict.props.onClick(); await settle(); });
  assert.ok(requests.some(url => url === `/api/media-organizer/batches/${batchId}?page=1&page_size=25&status_filter=conflict`));
  const results = view.root.findByType('table').findAllByType('tbody')[0];
  assert.equal(results.findAllByType('tr').length, 1);
  assert.ok(results.findAllByType('button').some(button => button.props.title === blockedUnit.unit));
  await act(async () => { button('全部结果').props.onClick(); await settle(); });
  assert.equal(view.root.findByType('table').findByType('tbody').findAllByType('tr').length, 2);
});

test('the task row conflicts deep link reads the first filtered page before showing results', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.method, 'GET');
    if (!url.includes('/batches/')) return Response.json(preview);
    if (!url.includes('/conflict?')) requests.push(url);
    return Response.json({ ...report, filtered_total: 1, items: [report.items[1]] });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}&result=conflict`);
  t.after(dispose);
  await waitForRenderedText(view, '全部结果');
  assert.deepEqual(requests, [`/api/media-organizer/batches/${batchId}?page=1&page_size=25&status_filter=conflict`]);
  assert.ok(view.root.findAllByType('button').some(button => button.props.title === blockedUnit.unit));
});

test('next conflict opens the correct filtered page and selects its first row', async t => {
  const units = Array.from({ length: 26 }, (_, index) => selection + '/conflict-' + (index + 1));
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const query = new URL(url, 'http://synthetic.local').searchParams;
    requests.push(url);
    if (url.includes('/conflict?')) {
      const unit = query.get('unit')!;
      const index = units.indexOf(unit);
      return Response.json({
        unit, position: index + 1, total: units.length, source: null, target: null, target_directory: null,
        target_path: unit + '/001.jpg', previous_unit: units[index - 1] ?? null, next_unit: units[index + 1] ?? null,
        can_recheck: true, read_only: true,
      });
    }
    const page = Number(query.get('page'));
    const start = (page - 1) * 25;
    return Response.json({ ...report, page, filtered_total: units.length, summary: { ...report.summary, conflict_count: units.length },
      items: units.slice(start, start + 25).map(unit => ({ unit, status: 'conflict' })) });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}&result=conflict`);
  t.after(dispose);
  const last = view.root.findByProps({ 'data-result-unit': units[24] });
  await act(async () => { last.props.onClick({ currentTarget: { focus() {} } }); await settle(); });
  await waitForRenderedText(view, '25 / 26');
  const next = view.root.findByProps({ 'aria-label': '下一处冲突', type: 'button' });
  await act(async () => { next.props.onClick(); await settle(); });
  await waitForRenderedText(view, '26 / 26');
  assert.ok(requests.includes(`/api/media-organizer/batches/${batchId}?page=2&page_size=25&status_filter=conflict`));
  assert.equal(view.root.findByProps({ 'data-result-unit': units[25] }).props['aria-expanded'], true);
});

test('the open image comparison crosses pages and lets the user move away from a conflict without two photos', async t => {
  const units = Array.from({ length: 26 }, (_, index) => `${selection}/conflict-${index + 1}`);
  const photo = (unit: string, name: string) => ({ name, type: 'file', path: `${unit}/${name}` });
  let loadNextPage: ((response: Response) => void) | undefined;
  let failNextDetail = true;
  const calls: URL[] = [];
  const resultPage = (page: number) => Response.json({ ...report, page, filtered_total: units.length,
    summary: { ...report.summary, conflict_count: units.length },
    items: units.slice((page - 1) * 25, page * 25).map(unit => ({ unit, status: 'conflict' })) });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const request = new URL(url, 'http://synthetic.local');
    calls.push(request);
    if (request.pathname.endsWith('/conflict')) {
      const unit = request.searchParams.get('unit')!;
      const position = units.indexOf(unit) + 1;
      if (position === 26 && failNextDetail) return Response.json({ detail: '暂时无法读取冲突' }, { status: 503 });
      return Response.json({ unit, position, total: units.length, source: photo(unit, 'original.jpg'),
        target: position === 26 ? null : photo(unit, '001.jpg'), target_directory: unit,
        target_path: `${unit}/001.jpg`, previous_unit: units[position - 2] ?? null, next_unit: units[position] ?? null,
        can_recheck: true, read_only: true });
    }
    if (request.searchParams.get('page') === '2') {
      if (!loadNextPage) return new Promise<Response>(resolve => { loadNextPage = resolve; });
      return resultPage(2);
    }
    return resultPage(1);
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}&result=conflict`);
  t.after(dispose);
  const lastOnPage = view.root.findByProps({ 'data-result-unit': units[24] });
  await act(async () => { lastOnPage.props.onClick({ currentTarget: { focus() {} } }); await settle(); });
  await waitForRenderedText(view, '25 / 26');
  act(() => view.root.findByProps({ 'aria-label': '放大对照 original.jpg' }).props.onClick({ currentTarget: { focus() {} } }));
  const dialog = view.root.findByType(OrganizerConflictCompare);
  assert.equal(dialog.props.navigation?.position, 25);
  await act(async () => { dialog.props.navigation.onNext(); await settle(); });
  assert.equal(view.root.findByType(OrganizerConflictCompare), dialog);
  assert.equal(dialog.props.pair, undefined);
  assert.equal(dialog.props.loading, true);
  assert.equal(dialog.props.navigation.onNext, undefined);
  assert.ok(loadNextPage);
  await act(async () => { loadNextPage?.(resultPage(2)); await settle(); });
  await waitForRenderedText(view, '暂时无法读取冲突');
  assert.equal(view.root.findByType(OrganizerConflictCompare), dialog);
  assert.equal(dialog.props.error, '暂时无法读取冲突');
  assert.equal(dialog.props.navigation.onNext, undefined);
  assert.equal(typeof dialog.props.navigation.onPrevious, 'function');
  await act(async () => { dialog.props.navigation.onPrevious(); await settle(); });
  await waitForRenderedText(view, '25 / 26');
  assert.equal(view.root.findByType(OrganizerConflictCompare), dialog);
  assert.equal(dialog.props.pair.source.path, `${units[24]}/original.jpg`);

  await act(async () => { dialog.props.navigation.onNext(); await settle(); });
  await waitForRenderedText(view, '暂时无法读取冲突');

  failNextDetail = false;
  await act(async () => { dialog.props.onRetry(); await settle(); });
  await waitForRenderedText(view, '26 / 26');
  assert.equal(dialog.props.pair, undefined);
  assert.equal(dialog.props.navigation.onNext, undefined);
  await act(async () => { dialog.props.navigation.onPrevious(); await settle(); });
  await waitForRenderedText(view, '25 / 26');
  assert.equal(view.root.findByType(OrganizerConflictCompare), dialog);
  assert.equal(dialog.props.pair.source.path, `${units[24]}/original.jpg`);
  assert.ok(calls.some(url => url.searchParams.get('page') === '2' && url.searchParams.get('status_filter') === 'conflict'));
});

for (const [cleanup, message] of [
  ['pending', '报告明细已排队回收'],
  ['released', '报告文件已回收'],
  ['missing', '报告文件已不存在'],
] as const) {
  test(`an organizer batch with ${cleanup} report cleanup skips its linked preview`, async t => {
    const requests: string[] = [];
    let finishResult!: (response: Response) => void;
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      assert.equal(options.method, 'GET');
      requests.push(url);
      if (url.includes('/batches/')) return new Promise<Response>(resolve => { finishResult = resolve; });
      return Response.json({ detail: '找不到此目录预览' }, { status: 404 });
    });
    const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}&batch=${batchId}`);
    try {
      assert.equal(requests.some(url => url.includes('/previews/')), false, 'read the batch before fetching its preview');
      finishResult(Response.json({ ...report, report_cleanup_status: cleanup, items: [], filtered_total: 0,
        summary: { success_count: 2, skipped_count: 0, conflict_count: 0, failed_count: 0 } }));
      await waitForRenderedText(view, message);
      assert.equal(requests.some(url => url.includes('/previews/')), false);
      const visible = JSON.stringify(view.toJSON());
      assert.match(visible, /整理结果/);
      assert.doesNotMatch(visible, /找不到此目录预览/);
      const stats = view.root.findByProps({ className: 'nfc-v2-batch-media-stats' });
      assert.equal(stats.findAllByType('strong')[0].children.join(''), '2');
    } finally {
      await act(dispose);
    }
  });
}

test('preview filtering and complete source-to-target mapping request the right pages', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.method, 'GET');
    requests.push(url);
    const query = new URLSearchParams(url.split('?')[1]);
    if (url.includes('/mappings/')) {
      const second = query.get('page') === '2';
      return Response.json({ page: second ? 2 : 1, page_size: 50, total_moves: 51, moves: [{
        source: selection + (second ? '/ready/last.jpg' : '/ready/first.jpg'),
        target: selection + (second ? '/ready/051.jpg' : '/ready/001.jpg'), kind: 'P', bytes: 20,
      }] });
    }
    return Response.json(preview);
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(dispose);
  await act(async () => {
    view.root.findByProps({ 'data-preview-filter': 'ready' }).props.onClick();
    await settle();
  });
  assert.ok(requests.some(url => url.includes('status_filter=ready')));
  const openMapping = view.root.findAllByType('button').find(button =>
    button.findAllByType('span').some(span => span.children.join('').includes('查看完整映射')));
  assert.ok(openMapping);
  await act(async () => { openMapping.props.onClick({ currentTarget: null }); await settle(); });
  assert.match(JSON.stringify(view.toJSON()), /first.jpg/);
  const nextPage = view.root.findAllByProps({ 'aria-label': '下一页' }).find(button => !button.props.disabled);
  assert.ok(nextPage);
  await act(async () => { nextPage.props.onClick(); await settle(); });
  assert.match(JSON.stringify(view.toJSON()), /last.jpg/);
  assert.ok(requests.some(url => url.endsWith('/mappings/preview-mapping?page=2&page_size=50')));
});

for (const width of [768, 1440]) {
  test(`organizer reports keep the mapping readable in the inspector at ${width}px`, async t => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { innerWidth: width, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} },
    });
    let disposeView: (() => void) | undefined;
    t.after(async () => {
      await act(async () => { disposeView?.(); });
      Reflect.deleteProperty(globalThis, 'window');
    });

    const skippedUnit = {
      ...readyUnit, unit: selection + '/skipped', status: 'skipped',
      mapping_id: null, reason: '当前目录没有待整理文件',
    };
    const source = selection + '/ready/' + '相册'.repeat(40) + '.jpg';
    const target = selection + '/ready/001.jpg';
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      assert.equal(options.method, 'GET');
      if (url.includes('/mappings/')) return Response.json({
        page: 1, page_size: 50, total_moves: 1, moves: [{ source, target, kind: 'P', bytes: 20 }],
      });
      if (url.includes('/batches/')) return Response.json({
        ...report,
        items: [...report.items, { unit: skippedUnit.unit, status: 'skipped', reason: '执行时跳过该目录' }],
      });
      return Response.json({ ...preview, units: [...preview.units, skippedUnit] });
    });

    let focusedMapping = false;
    const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}&batch=${batchId}`,
      <BatchPage />, element => element.props['aria-label'] === '完整源 → 目标映射' ? {
        focus() { focusedMapping = true; },
      } : null);
    disposeView = dispose;
    await waitForRenderedText(view, '返回预览');
    const backToPreview = view.root.findAllByType('button').find(button =>
      button.findAllByType('span').some(span => span.children.join('') === '返回预览'))!;
    await act(async () => { backToPreview.props.onClick(); });
    await waitForRenderedText(view, '整理预览');
    const gallery = view.root.findByProps({ role: 'list', 'aria-label': '逐目录整理预览' });
    assert.equal(gallery.findAllByProps({ className: 'nfc-unit-card' }).length, 3);
    act(() => gallery.findByProps({ type: 'button', title: skippedUnit.unit }).props.onClick());
    await waitForRenderedText(view, '当前目录没有待整理文件');
    act(() => gallery.findByProps({ type: 'button', title: blockedUnit.unit }).props.onClick());
    await waitForRenderedText(view, '目标路径已存在');
    act(() => gallery.findByProps({ type: 'button', title: readyUnit.unit }).props.onClick());
    const openMapping = view.root.findAllByType('button').find(button =>
      button.findAllByType('span').some(span => span.children.join('').includes('查看完整映射')));
    assert.ok(openMapping);
    let returnedFocus = false;
    const opener = { focus() { returnedFocus = true; } };
    await act(async () => { openMapping.props.onClick({ currentTarget: opener }); });
    await waitForRenderedText(view, source);
    assert.equal(focusedMapping, true, 'opening the mapping must bring keyboard focus into the report');

    assert.equal(view.root.findAllByType('caption').length, 0);
    const list = view.root.findByProps({ role: 'list', 'aria-label': '媒体文件位置调整明细' });
    assert.ok(list.findAllByType('li').length > 0);
    assert.ok(view.root.findAllByType('code').some(code => code.props.title === source));
    assert.ok(view.root.findAllByType('code').some(code => code.props.title === target));
    const closeMapping = view.root.findAllByType('button').find(button =>
      button.findAllByType('span').some(span => span.children.join('') === '关闭'));
    assert.ok(closeMapping);
    act(() => closeMapping.props.onClick());
    assert.equal(returnedFocus, true);
    const openResult = view.root.findAllByType('button').find(button =>
      button.findAllByType('span').some(span => span.children.join('') === '查看整理结果'))!;
    await act(async () => { openResult.props.onClick(); });
    await waitForRenderedText(view, '执行时跳过该目录');
    await waitForRenderedText(view, '目标路径已存在');
    assert.deepEqual(view.root.findAllByType('caption').map(caption => caption.children.join('')), ['各整理单元结果']);
    assert.equal(view.root.findAllByProps({ 'aria-label': '列表分页' }).length, 1);
  });
}


test('a legacy execution URL opens directory selection without a historical execution request', async t => {
  const requests = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected request');
  });
  const { view, dispose } = await openBatch('/batch?operation=semantic-media-organize&execution=35');
  t.after(dispose);
  assert.match(JSON.stringify(view.toJSON()), /选择文件夹后自动扫描子目录/);
  assert.equal(requests.mock.callCount(), 0);
});

test('Luolcy loose files remain selected across pages and an existing package creates one draft', async t => {
  const author = '/synthetic/Luolcy/2611/261123/作者';
  const photo = `${author}/封面.jpg`;
  const video = `${author}/短片.mp4`;
  const looseId = 'a'.repeat(64);
  const planId = '9007199254740995';
  const endpoint = `/api/media-organizer/previews/${previewId}/loose-files/${looseId}`;
  const requests: Array<{ url: string; body: unknown }> = [];
  let finishAssignment!: (response: Response) => void;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const body = options.body ? JSON.parse(String(options.body)) : undefined;
    requests.push({ url, body });
    if (url === `${endpoint}/assignments`) {
      return new Promise<Response>(resolve => { finishAssignment = resolve; });
    }
    const query = new URLSearchParams(url.split('?')[1]);
    if (url.startsWith(`${endpoint}?`)) {
      const second = query.get('page') === '2';
      return Response.json({
        job_id: previewId, loose_id: looseId, author, page: second ? 2 : 1, page_size: 50,
        total_files: 51, packages: ['原有资源包'], read_only: true,
        files: second ? [{ source: video, kind: 'V', bytes: 100 }] : [
          { source: photo, kind: 'P', bytes: 20 },
          ...Array.from({ length: 49 }, (_, index) => ({
            source: `${author}/${index}.jpg`, kind: 'P', bytes: 1,
          })),
        ],
      });
    }
    return Response.json({
      ...preview, selection: author, filtered_total: 1,
      units: [{
        ...readyUnit, unit: author, status: 'needs_assignment', reason: '作者层散件待确认归属',
        totals: { P: 50, V: 1, Other: 0 }, needed_moves: 0, renamed_count: 0, total_files: 51,
        mapping_id: null, loose_id: looseId, total_proposals: 0, sample_moves: [], truncated: false,
      }],
      summary: {
        ...preview.summary, unit_count: 1, ready_count: 0, blocked_count: 0, file_count: 51,
        totals: { P: 50, V: 1, Other: 0 }, needed_moves: 0, renamed_count: 0,
        needs_assignment_count: 1,
      },
    });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(dispose);
  assert.match(JSON.stringify(view.toJSON()), /待归属作者/);
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /确认整理全部/);
  await act(async () => {
    view.root.findByProps({ 'data-preview-filter': 'needs_assignment' }).props.onClick();
    await settle();
  });
  assert.ok(requests.some(({ url }) => url.includes('status_filter=needs_assignment')));
  const open = view.root.findAllByType('button').find(button =>
    button.findAllByType('span').some(span => span.children.join('').includes('查看散件')));
  assert.ok(open);
  await act(async () => { open.props.onClick({ currentTarget: null }); await settle(); });
  assert.ok(view.root.findByProps({ title: photo }));
  const checkboxEvent = { currentTarget: { checked: true, matches: () => false, closest: () => null } };
  act(() => view.root.findAllByType('input').find(input => input.props['aria-label'] === `选择 ${photo}`)!
    .props.onChange(checkboxEvent));
  const nextPage = view.root.findAllByProps({ 'aria-label': '下一页' }).find(button => !button.props.disabled);
  assert.ok(nextPage);
  await act(async () => { nextPage.props.onClick(); await settle(); });
  assert.ok(view.root.findByProps({ title: video }));
  act(() => {
    view.root.findAllByType('input').find(input => input.props['aria-label'] === `选择 ${video}`)!
      .props.onChange(checkboxEvent);
    view.root.findByProps({ id: 'media-organizer-existing-package' }).props.onChange({ target: { value: '原有资源包' } });
  });
  const submit = view.root.findByType('form');
  await act(async () => {
    submit.props.onSubmit({ preventDefault() {} });
    submit.props.onSubmit({ preventDefault() {} });
    await settle();
  });
  assert.deepEqual(requests.filter(request => request.body), [{
    url: `${endpoint}/assignments`, body: { sources: [photo, video], package_name: '原有资源包', new_package: false },
  }]);
  await act(async () => {
    finishAssignment(Response.json({ plan_id: planId, status: 'draft', expected_changes: 2 }));
    await settle();
  });
  assert.ok(view.root.findAllByType('a').some(link => link.props.href === `/plans/${planId}`));
  assert.match(JSON.stringify(view.toJSON()), /整理预览/);
});

test('a Luolcy author with no packages requires a valid new package name', async t => {
  const author = '/synthetic/Luolcy/2611/261123/独立作者';
  const file = `${author}/资料.txt`;
  const looseId = 'b'.repeat(64);
  const endpoint = `/api/media-organizer/previews/${previewId}/loose-files/${looseId}`;
  const drafts: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method === 'POST') {
      assert.equal(url, `${endpoint}/assignments`);
      drafts.push(JSON.parse(String(options.body)));
      return Response.json({ plan_id: '51', status: 'draft', expected_changes: 1 });
    }
    if (url.startsWith(`${endpoint}?`)) {
      return Response.json({
        job_id: previewId, loose_id: looseId, author, page: 1, page_size: 50, total_files: 1,
        packages: [], read_only: true, files: [{ source: file, kind: 'Other', bytes: 8 }],
      });
    }
    return Response.json({
      ...preview, selection: author, filtered_total: 1,
      units: [{
        ...readyUnit, unit: author, status: 'needs_assignment', reason: '作者层散件待确认归属',
        totals: { P: 0, V: 0, Other: 1 }, needed_moves: 0, renamed_count: 0,
        mapping_id: null, loose_id: looseId, total_proposals: 0, sample_moves: [], truncated: false,
      }],
      summary: {
        ...preview.summary, unit_count: 1, ready_count: 0, blocked_count: 0, file_count: 1,
        totals: { P: 0, V: 0, Other: 1 }, needed_moves: 0, renamed_count: 0, needs_assignment_count: 1,
      },
    });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&preview=${previewId}`);
  t.after(dispose);
  const open = view.root.findAllByType('button').find(button =>
    button.findAllByType('span').some(span => span.children.join('').includes('查看散件')));
  assert.ok(open);
  await act(async () => { open.props.onClick({ currentTarget: null }); await settle(); });
  assert.equal(view.root.findAllByProps({ id: 'media-organizer-existing-package' }).length, 0);
  const input = view.root.findByProps({ id: 'media-organizer-new-package' });
  act(() => {
    view.root.findAllByType('input').find(checkbox => checkbox.props['aria-label'] === `选择 ${file}`)!
      .props.onChange({ currentTarget: { checked: true, matches: () => false, closest: () => null } });
    input.props.onChange({ target: { value: '../同日其他作者' } });
  });
  const submit = view.root.findByType('form');
  act(() => { void submit.props.onSubmit({ preventDefault() {} }); });
  assert.deepEqual(drafts, []);
  assert.match(JSON.stringify(view.toJSON()), /请输入合法的资源包目录名/);

  act(() => input.props.onChange({ target: { value: '新建资源包' } }));
  await act(async () => { submit.props.onSubmit({ preventDefault() {} }); await settle(); });
  assert.deepEqual(drafts, [{ sources: [file], package_name: '新建资源包', new_package: true }]);
  assert.ok(view.root.findAllByType('a').some(link => link.props.href === '/plans/51'));
});

test('a large assignment plan ID stays exact through detail, freeze, validate and confirmed execute', async t => {
  const planId = '9007199254740993';
  const endpoint = `/api/plans/${planId}`;
  const reads: string[] = [];
  const writes: string[] = [];
  let status = 'draft';
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { innerWidth: 1280, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {} },
  });
  let disposeRoute: (() => void) | undefined;
  t.after(async () => {
    await act(async () => { disposeRoute?.(); });
    Reflect.deleteProperty(globalThis, 'window');
  });
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (options.method === 'POST') {
      writes.push(url);
      if (url === `${endpoint}/freeze`) status = 'frozen';
      if (url === `${endpoint}/validate`) status = 'ready';
      if (url === `${endpoint}/execute`) status = 'executing';
      return Response.json({ status, work_job_id: 21 });
    }
    reads.push(url);
    if (url === '/api/settings') return Response.json({ allow_mutation: true });
    if (url === `${endpoint}/recycle-preflight`) return Response.json({ status: 'not_applicable', count: 0 });
    if (url.startsWith(`${endpoint}/operation-journal?`)) {
      return Response.json({ items: [], total: 0, page: 1, page_size: 1 });
    }
    assert.equal(url, `${endpoint}?page=1&page_size=50`);
    const payload = {
      id: 0, name: '散件归属计划', kind: 'luolcy-author-assignment', status,
      expected_changes: 1, expected_reclaim_bytes: 0, created_at: '2026-11-23T03:00:00Z', items: [],
    };
    // Legacy responses serialize the ID as a JSON number, which is rounded by the JS parser.
    return new Response(JSON.stringify(payload).replace('"id":0', `"id":${planId}`));
  });
  const { view, dispose } = await openBatch(`/plans/${planId}`, <Routes>
    <Route path="/plans/:id" element={<PlanDetailPage />} />
  </Routes>);
  disposeRoute = dispose;
  assert.ok(reads.includes(`${endpoint}?page=1&page_size=50`));
  assert.ok(reads.includes(`${endpoint}/operation-journal?page=1&page_size=1`));
  assert.match(JSON.stringify(view.toJSON()), /9007199254740993/);

  for (const label of ['冻结计划 (Freeze)', 'SHA256 实时校验 (Validate)', '执行计划 (Execute)']) {
    const action = view.root.findAllByType('button').find(button =>
      button.findAllByType('span').some(span => span.children.join('') === label));
    assert.ok(action && !action.props.disabled, label);
    await act(async () => { action.props.onClick(); await settle(); });
  }
  let confirmation = view.root.findAllByType(ConsoleConfirmDialog).find(dialog => dialog.props.open);
  for (let attempt = 0; attempt < 30 && confirmation?.props.disabled; attempt++) {
    await act(settle);
    confirmation = view.root.findAllByType(ConsoleConfirmDialog).find(dialog => dialog.props.open);
  }
  assert.ok(confirmation && !confirmation.props.disabled);
  assert.ok(reads.includes(`${endpoint}/recycle-preflight`));
  const identityLine = confirmation.props.description.props.children[0];
  assert.match(React.Children.toArray(identityLine.props.children).join(''), /9007199254740993/);
  await act(async () => { confirmation.props.onConfirm(); await settle(); });
  assert.deepEqual(writes, [`${endpoint}/freeze`, `${endpoint}/validate`, `${endpoint}/execute`]);
});

test('a completed result keeps both November folders separate and requests the selected date', async t => {
  const luolcy = '/data/Else/Luolcy/2611';
  const other = '/data/Else/2611';
  const day = other + '/261123';
  const requests: string[] = [];
  const reportFixture = {
    ...report, selection: '/data/Else',
    organized_months: [
      { kind: 'luolcy', month: '2611', directory: luolcy, unit_count: 2,
        days: [{ date: '261120', directory: luolcy + '/261120', unit_count: 2 }] },
      { kind: 'other', month: '2611', directory: other, unit_count: 1,
        days: [{ date: '261123', directory: day, unit_count: 1 }] },
    ],
  };
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    const query = new URL(url, 'http://synthetic.local').searchParams;
    return Response.json(query.get('date_directory') === day
      ? { ...reportFixture, filtered_total: 1, items: [{ unit: day + '/已整理作品', status: 'success' }] }
      : reportFixture);
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}`);
  t.after(dispose);
  await waitForRenderedText(view, '本次整理的日期');
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /正在读取目录预览/);
  const months = view.root.findByProps({ 'aria-label': '本次整理的日期' });
  const otherMonth = months.findAllByType('button').find(button =>
    button.findAllByType('code').some(code => code.children.join('') === other))!;
  act(() => otherMonth.props.onClick());
  const dayButton = months.findAllByType('button').find(button =>
    button.findAllByType('code').some(code => code.children.join('') === '261123/'))!;
  await act(async () => { dayButton.props.onClick(); await settle(); });
  await waitForRenderedText(view, '已整理作品');
  assert.ok(requests.includes(`/api/media-organizer/batches/${batchId}?page=1&page_size=25&date_directory=${encodeURIComponent(day)}`));
  assert.equal(dayButton.props['aria-pressed'], true);
  assert.equal(view.root.findByType('tbody').findAllByType('tr').length, 1);
});

test('the failure total filters the complete batch and preserves full error paths', async t => {
  const failed = [
    { unit: selection + '/作品/旧目录/P [67 172.7MiB]', status: 'failed', reason: '找不到原父目录' },
    { unit: selection + '/作品/旧目录/V [5 224.7MiB]', status: 'failed', reason: '找不到原父目录' },
  ];
  let finishFiltering!: () => void;
  const loadingFailures = new Promise<void>(resolve => { finishFiltering = resolve; });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.includes('/batches/')) return Response.json(preview);
    requests.push(url);
    const query = new URL(url, 'http://synthetic.local').searchParams;
    const summary = { success_count: 17, skipped_count: 17276, conflict_count: 0, failed_count: 2 };
    const directory = selection + '/Luolcy/2611';
    const organized_months = [{ kind: 'luolcy', month: '2611', directory, unit_count: 6,
      days: [{ date: '261130', directory: directory + '/261130', unit_count: 6 }] }];
    const filtered = query.get('status_filter') === 'failed';
    if (filtered) await loadingFailures;
    return Response.json({ ...report, summary, organized_months, filtered_total: filtered ? 2 : 17295,
      items: filtered ? failed : [report.items[0]] });
  });
  const { view, dispose } = await openBatch(`/batch?operation=media-organize&batch=${batchId}`);
  t.after(() => act(dispose));
  await waitForRenderedText(view, '本次整理的日期');
  const dateSummary = view.root.findByProps({ 'aria-label': '本次整理的日期' });
  const header = view.root.findByType('thead');
  const failure = view.root.findAllByType('button').find(node => node.props['data-outcome'] === 'failed');
  assert.ok(failure);
  act(() => failure.props.onClick());
  assert.equal(failure.props['aria-pressed'], true);
  await waitForRenderedText(view, '正在读取失败记录…');
  assert.equal(view.root.findByType('thead'), header);
  assert.equal(view.root.findByProps({ 'aria-label': '本次整理的日期' }), dateSummary);
  assert.equal(view.root.findByType('tbody').findAllByType('tr').length, 2);
  assert.ok(view.root.findByType('tbody').findAllByType('tr').every(row => row.props['aria-hidden'] === true));
  await act(async () => { finishFiltering(); });
  await waitForRenderedText(view, '找不到原父目录');
  assert.ok(requests.includes(`/api/media-organizer/batches/${batchId}?page=1&page_size=25&status_filter=failed`));
  assert.equal(view.root.findByType('thead'), header);
  assert.equal(view.root.findByProps({ 'aria-label': '本次整理的日期' }), dateSummary);
  assert.ok(dateSummary.findAllByType('code').some(node => node.children.join('') === '261130/'));
  assert.doesNotMatch(JSON.stringify(view.toJSON()), /正在读取目录预览/);
  assert.deepEqual(view.root.findByType('tbody').findAllByType('strong').map(node => node.children.join('')),
    failed.map(row => row.unit));

  const all = view.root.findAllByType('button').find(node => node.children.join('') === '全部结果');
  assert.ok(all);
  await act(async () => { all.props.onClick(); await settle(); });
  assert.equal(view.root.findByType('tbody').findAllByType('tr').length, 1);
});

test('holding a ready conflict image reveals the peer only until release, cancellation, leaving or losing focus', async t => {
  const { ConflictHoldButton } = await import('../src/pages/Batch/ConflictHoldButton');
  const win = new EventTarget();
  const doc = new EventTarget();
  const winDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const docDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  t.after(() => {
    if (winDescriptor) Object.defineProperty(globalThis, 'window', winDescriptor); else Reflect.deleteProperty(globalThis, 'window');
    if (docDescriptor) Object.defineProperty(globalThis, 'document', docDescriptor); else Reflect.deleteProperty(globalThis, 'document');
  });
  const parent = (disabled = false) => <ConflictHoldButton disabled={disabled} side="source" held={false}
    onChange={(_, held) => changes.push(held)} />;
  const changes: boolean[] = [];
  let view!: ReactTestRenderer;
  act(() => { view = TestRenderer.create(parent()); });
  t.after(() => act(() => view.unmount()));
  const b = () => view.root.findByType('button').props;
  const node = { focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 4, top: 4, right: 36, bottom: 36 }) };
  const pointer = { button: 0, pointerId: 1, isPrimary: true, preventDefault() {}, currentTarget: node };
  const key = { key: ' ', preventDefault() {}, nativeEvent: {}, repeat: false };
  act(() => { b().onPointerDown(pointer); b().onPointerUp({ ...pointer, pointerId: 2 }); b().onPointerMove({ ...pointer, clientX: 40, clientY: 28 }); });
  act(() => { b().onKeyDown(key); b().onKeyDown({ ...key, repeat: true }); b().onKeyUp(key); });
  act(() => { b().onPointerDown(pointer); b().onPointerCancel(pointer); });
  act(() => { b().onPointerDown(pointer); b().onLostPointerCapture(pointer); });
  act(() => { b().onKeyDown(key); win.dispatchEvent(new Event('blur')); });
  assert.deepEqual(changes, [true,false,true,false,true,false,true,false,true,false]);
  act(() => { view.update(parent(true)); });
  act(() => { b().onKeyDown(key); });
  assert.equal(b().disabled, true);
  assert.equal(changes.at(-1), false);
});
